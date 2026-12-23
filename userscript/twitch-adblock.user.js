// ==UserScript==
// @name         Twitch Adblock
// @namespace    https://github.com/PlugPlayStudio/twitch-adblock
// @version      2.1.1
// @description  Blocks Twitch pre-roll and mid-roll ads via optional manifest proxy, local multi-profile waterfall, strict segment filtering, and quality forcelock.
// @author       PlugPlayStudio
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.meta.js
// @downloadURL  https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_xmlhttpRequest
// @connect      *
// @license      MIT
// ==/UserScript==

(() => {
  // src/core/config.js
  var STORAGE_KEY = "twitch_adblock_v2_config";
  var SECRET_STORAGE_KEY = "twitch_adblock_v2_secrets";
  var STATS_STORAGE_KEY = "twitch_adblock_v2_stats";
  var STATS_LOCK_NAME = "twitch_adblock_v2_stats_lock";
  var STATS_BROADCAST_CHANNEL = "twitch_adblock_v2_stats_sync";
  var STATS_SCHEMA_VERSION = 2;
  var MAX_PERSISTED_CONFIRMED_IDS = 200;
  var MAX_TAB_COUNTERS = 64;
  var METRIC_KEYS = Object.freeze(["d", "p", "s", "u", "f"]);
  var MONOTONIC_METRICS = Object.freeze(["d", "p", "u", "f"]);
  function createTabId(nowMs = Date.now()) {
    const rand = Math.random().toString(36).slice(2, 10);
    const ts = Math.max(0, Math.floor(nowMs)).toString(36).padStart(9, "0");
    return `t_${ts}_${rand}`;
  }
  function parseTabOrder(tabId) {
    const m = typeof tabId === "string" ? tabId.match(/^t_([0-9a-z]+)_/) : null;
    if (m) {
      const parsed = parseInt(m[1], 36);
      if (Number.isFinite(parsed) && parsed >= 0) return { ts: parsed, id: tabId };
    }
    return { ts: 0, id: String(tabId || "") };
  }
  function compareTabOrder(aId, bId) {
    const a = parseTabOrder(aId);
    const b = parseTabOrder(bId);
    if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  }
  function emptyCounts() {
    return { d: 0, p: 0, s: 0, u: 0, f: 0 };
  }
  function emptyMetricEvents() {
    return { d: {}, p: {}, u: {}, f: {} };
  }
  function emptyMetricWatermarks() {
    return { d: null, p: null, u: null, f: null };
  }
  function toNonNegIntVal(val) {
    const num = Number(val);
    return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
  }
  var DEFAULT_STATS = Object.freeze({
    schemaVersion: STATS_SCHEMA_VERSION,
    adBreaksDetectedCount: 0,
    adBreaksProcessedCount: 0,
    adBreaksSuppressedCount: 0,
    adBlockingUnconfirmedCount: 0,
    adSuppressionFailedCount: 0,
    confirmedAdBreakIds: Object.freeze([]),
    resetGeneration: 0,
    lastUpdatedAt: 0,
    baseCounts: Object.freeze({ d: 0, p: 0, s: 0, u: 0, f: 0 }),
    suppressedEvents: Object.freeze({}),
    metricEvents: Object.freeze({ d: Object.freeze({}), p: Object.freeze({}), u: Object.freeze({}), f: Object.freeze({}) }),
    metricWatermarks: Object.freeze({ d: null, p: null, u: null, f: null }),
    tabCounters: Object.freeze({}),
    tabCompactedWatermark: null,
    compactedWatermark: null
  });
  function sanitizeConfirmedIds(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = /* @__PURE__ */ new Set();
    const out = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > 256 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    if (out.length > MAX_PERSISTED_CONFIRMED_IDS) {
      return out.slice(out.length - MAX_PERSISTED_CONFIRMED_IDS);
    }
    return out;
  }
  function sanitizeEventKey(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 256) return null;
    return trimmed;
  }
  function sanitizeSuppressedEvents(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      const key = sanitizeEventKey(k);
      if (!key) continue;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        out[key] = {
          s: v.s === 0 ? 0 : 1,
          r: Math.max(1, toNonNegIntVal(v.r) || 1),
          t: toNonNegIntVal(v.t)
        };
      } else if (v === 0 || v === 1) {
        out[key] = { s: v, r: 1, t: 0 };
      }
    }
    return out;
  }
  function sanitizeTabCounters(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [tabId, vals] of Object.entries(raw)) {
      if (!tabId || tabId.length > 64 || !vals || typeof vals !== "object" || Array.isArray(vals)) continue;
      out[tabId] = {
        d: toNonNegIntVal(vals.d),
        p: toNonNegIntVal(vals.p),
        s: toNonNegIntVal(vals.s),
        u: toNonNegIntVal(vals.u),
        f: toNonNegIntVal(vals.f)
      };
    }
    return out;
  }
  function sanitizeWatermark(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const k = sanitizeEventKey(raw.k);
    if (!k) return null;
    return { t: toNonNegIntVal(raw.t), k };
  }
  function compareWatermark(a, b) {
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    if (a.t !== b.t) return a.t < b.t ? -1 : 1;
    if (a.k === b.k) return 0;
    return a.k < b.k ? -1 : 1;
  }
  function computeConfirmedIds(suppressedEvents) {
    return Object.entries(suppressedEvents).filter(([, rec]) => rec && rec.s === 1).map(([k]) => k);
  }
  function sanitizeMetricMap(raw, fallbackTs = 0) {
    const out = {};
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const key = sanitizeEventKey(item);
        if (key) out[key] = fallbackTs;
      }
      return out;
    }
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw)) {
      const key = sanitizeEventKey(k);
      if (!key) continue;
      out[key] = toNonNegIntVal(v);
    }
    return out;
  }
  function sanitizeMetricWatermarks(raw) {
    const out = emptyMetricWatermarks();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const mk of MONOTONIC_METRICS) {
      out[mk] = sanitizeWatermark(raw[mk]);
    }
    return out;
  }
  function sanitizeTabWatermark(raw) {
    if (typeof raw === "string" && raw.trim()) return raw.trim().slice(0, 64);
    if (raw && typeof raw === "object" && typeof raw.id === "string" && raw.id.trim()) return raw.id.trim().slice(0, 64);
    return null;
  }
  function computeTotals(baseCounts, suppressedEvents, metricEvents, tabCounters) {
    const totals = { ...emptyCounts() };
    for (const mk of METRIC_KEYS) {
      totals[mk] = toNonNegIntVal(baseCounts[mk]);
    }
    for (const rec of Object.values(suppressedEvents)) {
      if (rec && rec.s === 1) totals.s += 1;
    }
    for (const mk of MONOTONIC_METRICS) {
      const map = metricEvents[mk];
      totals[mk] += map && typeof map === "object" ? Object.keys(map).length : 0;
    }
    for (const tc of Object.values(tabCounters)) {
      for (const mk of METRIC_KEYS) {
        totals[mk] += toNonNegIntVal(tc[mk]);
      }
    }
    return totals;
  }
  function compactState(baseCounts, suppressedEvents, metricEvents, metricWatermarks, tabCounters, tabCompactedWatermark, compactedWatermark) {
    const nextBase = { ...baseCounts };
    const nextSuppressed = { ...suppressedEvents };
    const nextMetric = {
      d: { ...metricEvents.d || {} },
      p: { ...metricEvents.p || {} },
      u: { ...metricEvents.u || {} },
      f: { ...metricEvents.f || {} }
    };
    const nextMetricWm = {
      d: metricWatermarks?.d ? { ...metricWatermarks.d } : null,
      p: metricWatermarks?.p ? { ...metricWatermarks.p } : null,
      u: metricWatermarks?.u ? { ...metricWatermarks.u } : null,
      f: metricWatermarks?.f ? { ...metricWatermarks.f } : null
    };
    const nextTabs = {};
    for (const [tid, vals] of Object.entries(tabCounters)) nextTabs[tid] = { ...vals };
    let nextWm = compactedWatermark ? { ...compactedWatermark } : null;
    let nextTabWm = sanitizeTabWatermark(tabCompactedWatermark);
    const supEntries = Object.entries(nextSuppressed);
    if (supEntries.length > MAX_PERSISTED_CONFIRMED_IDS) {
      supEntries.sort(([kA, vA], [kB, vB]) => {
        if (vA.t !== vB.t) return vA.t - vB.t;
        return kA < kB ? -1 : kA > kB ? 1 : 0;
      });
      const toFold = supEntries.length - MAX_PERSISTED_CONFIRMED_IDS;
      for (let i = 0; i < toFold; i += 1) {
        const [k, rec] = supEntries[i];
        if (rec.s === 1) nextBase.s += 1;
        delete nextSuppressed[k];
        const wm = { t: rec.t, k };
        if (!nextWm || compareWatermark(wm, nextWm) > 0) nextWm = wm;
      }
    }
    for (const mk of MONOTONIC_METRICS) {
      const entries = Object.entries(nextMetric[mk]);
      if (entries.length > MAX_PERSISTED_CONFIRMED_IDS) {
        entries.sort(([kA, tA], [kB, tB]) => {
          if (tA !== tB) return tA - tB;
          return kA < kB ? -1 : kA > kB ? 1 : 0;
        });
        const overflow = entries.length - MAX_PERSISTED_CONFIRMED_IDS;
        for (let i = 0; i < overflow; i += 1) {
          const [k, ts] = entries[i];
          nextBase[mk] += 1;
          delete nextMetric[mk][k];
          const wm = { t: ts, k };
          if (!nextMetricWm[mk] || compareWatermark(wm, nextMetricWm[mk]) > 0) nextMetricWm[mk] = wm;
        }
      }
    }
    const tabKeys = Object.keys(nextTabs);
    if (tabKeys.length > MAX_TAB_COUNTERS) {
      const excess = tabKeys.length - MAX_TAB_COUNTERS;
      tabKeys.sort(compareTabOrder);
      for (let i = 0; i < excess; i += 1) {
        const tid = tabKeys[i];
        const vals = nextTabs[tid];
        for (const mk of METRIC_KEYS) nextBase[mk] += toNonNegIntVal(vals[mk]);
        delete nextTabs[tid];
        if (!nextTabWm || compareTabOrder(tid, nextTabWm) > 0) nextTabWm = tid;
      }
    }
    return {
      baseCounts: nextBase,
      suppressedEvents: nextSuppressed,
      metricEvents: nextMetric,
      metricWatermarks: nextMetricWm,
      tabCounters: nextTabs,
      tabCompactedWatermark: nextTabWm,
      compactedWatermark: nextWm
    };
  }
  function buildStatsObject({
    baseCounts,
    suppressedEvents,
    metricEvents,
    metricWatermarks = emptyMetricWatermarks(),
    tabCounters,
    tabCompactedWatermark = null,
    compactedWatermark,
    resetGeneration,
    lastUpdatedAt
  }) {
    const compacted = compactState(
      baseCounts,
      suppressedEvents,
      metricEvents,
      metricWatermarks,
      tabCounters,
      tabCompactedWatermark,
      compactedWatermark
    );
    const totals = computeTotals(compacted.baseCounts, compacted.suppressedEvents, compacted.metricEvents, compacted.tabCounters);
    const confirmedIds = computeConfirmedIds(compacted.suppressedEvents);
    return {
      schemaVersion: STATS_SCHEMA_VERSION,
      adBreaksDetectedCount: totals.d,
      adBreaksProcessedCount: totals.p,
      adBreaksSuppressedCount: totals.s,
      adBlockingUnconfirmedCount: totals.u,
      adSuppressionFailedCount: totals.f,
      confirmedAdBreakIds: confirmedIds,
      resetGeneration: toNonNegIntVal(resetGeneration),
      lastUpdatedAt: toNonNegIntVal(lastUpdatedAt),
      baseCounts: compacted.baseCounts,
      suppressedEvents: compacted.suppressedEvents,
      metricEvents: compacted.metricEvents,
      metricWatermarks: compacted.metricWatermarks,
      tabCounters: compacted.tabCounters,
      tabCompactedWatermark: compacted.tabCompactedWatermark,
      compactedWatermark: compacted.compactedWatermark
    };
  }
  function sanitizeStats(raw) {
    const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const lastUpdatedAt = toNonNegIntVal(src.lastUpdatedAt);
    const resetGeneration = toNonNegIntVal(src.resetGeneration);
    const scalarCounts = {
      d: toNonNegIntVal(src.adBreaksDetectedCount),
      p: toNonNegIntVal(src.adBreaksProcessedCount),
      s: toNonNegIntVal(src.adBreaksSuppressedCount),
      u: toNonNegIntVal(src.adBlockingUnconfirmedCount),
      f: toNonNegIntVal(src.adSuppressionFailedCount)
    };
    const hasStructuredCrdt = Boolean(src.baseCounts && typeof src.baseCounts === "object" && !Array.isArray(src.baseCounts));
    const rawConfirmedIds = sanitizeConfirmedIds(src.confirmedAdBreakIds);
    if (hasStructuredCrdt) {
      const baseCounts2 = {
        d: toNonNegIntVal(src.baseCounts.d),
        p: toNonNegIntVal(src.baseCounts.p),
        s: toNonNegIntVal(src.baseCounts.s),
        u: toNonNegIntVal(src.baseCounts.u),
        f: toNonNegIntVal(src.baseCounts.f)
      };
      const suppressedEvents2 = sanitizeSuppressedEvents(src.suppressedEvents);
      const metricEvents = {
        d: sanitizeMetricMap(src.metricEvents?.d, lastUpdatedAt),
        p: sanitizeMetricMap(src.metricEvents?.p, lastUpdatedAt),
        u: sanitizeMetricMap(src.metricEvents?.u, lastUpdatedAt),
        f: sanitizeMetricMap(src.metricEvents?.f, lastUpdatedAt)
      };
      const metricWatermarks = sanitizeMetricWatermarks(src.metricWatermarks);
      const tabCounters = sanitizeTabCounters(src.tabCounters);
      const tabCompactedWatermark = sanitizeTabWatermark(src.tabCompactedWatermark);
      const compactedWatermark = sanitizeWatermark(src.compactedWatermark);
      return buildStatsObject({
        baseCounts: baseCounts2,
        suppressedEvents: suppressedEvents2,
        metricEvents,
        metricWatermarks,
        tabCounters,
        tabCompactedWatermark,
        compactedWatermark,
        resetGeneration,
        lastUpdatedAt
      });
    }
    const suppressedEvents = {};
    for (const id of rawConfirmedIds) {
      suppressedEvents[id] = { s: 1, r: 1, t: lastUpdatedAt };
    }
    const baseCounts = {
      d: scalarCounts.d,
      p: scalarCounts.p,
      s: Math.max(0, scalarCounts.s - rawConfirmedIds.length),
      u: scalarCounts.u,
      f: scalarCounts.f
    };
    return buildStatsObject({
      baseCounts,
      suppressedEvents,
      metricEvents: emptyMetricEvents(),
      metricWatermarks: emptyMetricWatermarks(),
      tabCounters: {},
      tabCompactedWatermark: null,
      compactedWatermark: null,
      resetGeneration,
      lastUpdatedAt
    });
  }
  function mergeStats(currentRaw, incomingRaw) {
    const current = sanitizeStats(currentRaw);
    const incoming = sanitizeStats(incomingRaw);
    if (incoming.resetGeneration > current.resetGeneration) {
      return incoming;
    }
    if (current.resetGeneration > incoming.resetGeneration) {
      return current;
    }
    const mergedWm = compareWatermark(current.compactedWatermark, incoming.compactedWatermark) >= 0 ? current.compactedWatermark : incoming.compactedWatermark;
    const mergedMetricWm = emptyMetricWatermarks();
    for (const mk of MONOTONIC_METRICS) {
      mergedMetricWm[mk] = compareWatermark(current.metricWatermarks[mk], incoming.metricWatermarks[mk]) >= 0 ? current.metricWatermarks[mk] : incoming.metricWatermarks[mk];
    }
    let mergedTabWm = current.tabCompactedWatermark;
    if (incoming.tabCompactedWatermark && (!mergedTabWm || compareTabOrder(incoming.tabCompactedWatermark, mergedTabWm) > 0)) {
      mergedTabWm = incoming.tabCompactedWatermark;
    }
    const baseCounts = {
      d: Math.max(current.baseCounts.d, incoming.baseCounts.d),
      p: Math.max(current.baseCounts.p, incoming.baseCounts.p),
      s: Math.max(current.baseCounts.s, incoming.baseCounts.s),
      u: Math.max(current.baseCounts.u, incoming.baseCounts.u),
      f: Math.max(current.baseCounts.f, incoming.baseCounts.f)
    };
    const suppressedEvents = {};
    const allSupKeys = /* @__PURE__ */ new Set([
      ...Object.keys(current.suppressedEvents),
      ...Object.keys(incoming.suppressedEvents)
    ]);
    for (const key of allSupKeys) {
      const a = current.suppressedEvents[key];
      const b = incoming.suppressedEvents[key];
      let winner = a && !b ? a : b && !a ? b : null;
      if (!winner) {
        if (a.r !== b.r) winner = a.r > b.r ? a : b;
        else if (a.t !== b.t) winner = a.t > b.t ? a : b;
        else winner = a.s === 0 || b.s === 0 ? { s: 0, r: a.r, t: a.t } : a;
      }
      if (mergedWm && compareWatermark({ t: winner.t, k: key }, mergedWm) <= 0) {
        continue;
      }
      suppressedEvents[key] = { ...winner };
    }
    const metricEvents = emptyMetricEvents();
    for (const mk of MONOTONIC_METRICS) {
      const allKeys = /* @__PURE__ */ new Set([
        ...Object.keys(current.metricEvents[mk]),
        ...Object.keys(incoming.metricEvents[mk])
      ]);
      for (const key of allKeys) {
        const a = current.metricEvents[mk][key];
        const b = incoming.metricEvents[mk][key];
        const ts = a !== void 0 && b !== void 0 ? Math.max(a, b) : a !== void 0 ? a : b;
        if (mergedMetricWm[mk] && compareWatermark({ t: ts, k: key }, mergedMetricWm[mk]) <= 0) {
          continue;
        }
        metricEvents[mk][key] = ts;
      }
    }
    const tabCounters = {};
    const allTabIds = /* @__PURE__ */ new Set([
      ...Object.keys(current.tabCounters),
      ...Object.keys(incoming.tabCounters)
    ]);
    for (const tid of allTabIds) {
      if (mergedTabWm && compareTabOrder(tid, mergedTabWm) <= 0) {
        continue;
      }
      const a = current.tabCounters[tid] || emptyCounts();
      const b = incoming.tabCounters[tid] || emptyCounts();
      tabCounters[tid] = {
        d: Math.max(a.d, b.d),
        p: Math.max(a.p, b.p),
        s: Math.max(a.s, b.s),
        u: Math.max(a.u, b.u),
        f: Math.max(a.f, b.f)
      };
    }
    return buildStatsObject({
      baseCounts,
      suppressedEvents,
      metricEvents,
      metricWatermarks: mergedMetricWm,
      tabCounters,
      tabCompactedWatermark: mergedTabWm,
      compactedWatermark: mergedWm,
      resetGeneration: current.resetGeneration,
      lastUpdatedAt: Math.max(current.lastUpdatedAt, incoming.lastUpdatedAt)
    });
  }
  var DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    proxyUrl: "",
    useProxy: false,
    qualityForcelock: true,
    preferredQuality: "chunked",
    allow2kHevc: true,
    strictMode: true,
    noBackupMode: "strict",
    autoMuteAds: false,
    debugLogging: false,
    accentColor: "#0a84ff",
    performanceMode: false,
    reducedMotion: false,
    pillRight: 20,
    pillBottom: 20,
    hasProxyApiKey: false
  });
  function validateAccentColor(rawColor) {
    if (typeof rawColor !== "string") return DEFAULT_CONFIG.accentColor;
    const trimmed = rawColor.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
    if (/^[0-9a-f]{6}$/.test(trimmed)) return `#${trimmed}`;
    return DEFAULT_CONFIG.accentColor;
  }
  function validateProxyUrl(rawUrl) {
    if (typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "";
      }
      if (parsed.username || parsed.password) {
        return "";
      }
      const cleanPath = parsed.pathname.replace(/\/+$/, "");
      return `${parsed.origin}${cleanPath}`;
    } catch {
      return "";
    }
  }
  function sanitizePublicConfig(raw, hasProxyApiKey = false, { migrateLegacyNoBackup = false } = {}) {
    const source = raw && typeof raw === "object" ? raw : {};
    const normalizeBool = (key) => typeof source[key] === "boolean" ? source[key] : DEFAULT_CONFIG[key];
    const normalizeStr = (key) => typeof source[key] === "string" ? source[key].trim() : DEFAULT_CONFIG[key];
    const normalizeCoord = (key) => typeof source[key] === "number" && Number.isFinite(source[key]) ? Math.max(12, Math.round(source[key])) : DEFAULT_CONFIG[key];
    const normalizedProxyUrl = validateProxyUrl(source.proxyUrl);
    const normalizedNoBackupMode = source.noBackupMode === "stream-continuity" ? "stream-continuity" : source.noBackupMode === "mute-keep" ? migrateLegacyNoBackup ? "stream-continuity" : "mute-keep" : DEFAULT_CONFIG.noBackupMode;
    const normalizedAutoMuteAds = normalizedNoBackupMode === "stream-continuity" || normalizedNoBackupMode === "mute-keep" ? false : normalizeBool("autoMuteAds");
    return {
      enabled: normalizeBool("enabled"),
      proxyUrl: normalizedProxyUrl,
      useProxy: normalizeBool("useProxy"),
      qualityForcelock: normalizeBool("qualityForcelock"),
      preferredQuality: normalizeStr("preferredQuality") || DEFAULT_CONFIG.preferredQuality,
      allow2kHevc: normalizeBool("allow2kHevc"),
      strictMode: normalizeBool("strictMode"),
      noBackupMode: normalizedNoBackupMode,
      autoMuteAds: normalizedAutoMuteAds,
      debugLogging: normalizeBool("debugLogging"),
      accentColor: validateAccentColor(source.accentColor),
      performanceMode: normalizeBool("performanceMode"),
      reducedMotion: normalizeBool("reducedMotion"),
      pillRight: normalizeCoord("pillRight"),
      pillBottom: normalizeCoord("pillBottom"),
      hasProxyApiKey: Boolean(hasProxyApiKey)
    };
  }
  function parseJsonObject(raw) {
    if (!raw) return null;
    if (typeof raw === "object") return raw;
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
  var ConfigStore = class {
    /**
     * @param {object} [storageAdapter] Optional dependency injection for testing
     */
    constructor(storageAdapter = {}) {
      this.gmGetValue = typeof storageAdapter.gmGetValue === "function" ? storageAdapter.gmGetValue : typeof GM_getValue === "function" ? GM_getValue : null;
      this.gmSetValue = typeof storageAdapter.gmSetValue === "function" ? storageAdapter.gmSetValue : typeof GM_setValue === "function" ? GM_setValue : null;
      this.gmAddValueChangeListener = typeof storageAdapter.gmAddValueChangeListener === "function" ? storageAdapter.gmAddValueChangeListener : typeof GM_addValueChangeListener === "function" ? GM_addValueChangeListener : null;
      this.gmRemoveValueChangeListener = typeof storageAdapter.gmRemoveValueChangeListener === "function" ? storageAdapter.gmRemoveValueChangeListener : typeof GM_removeValueChangeListener === "function" ? GM_removeValueChangeListener : null;
      this.localStorageRef = storageAdapter.localStorage !== void 0 ? storageAdapter.localStorage : globalThis.localStorage ?? null;
      this.listeners = /* @__PURE__ */ new Set();
      this.statsListeners = /* @__PURE__ */ new Set();
      this.tabId = typeof storageAdapter.tabId === "string" && storageAdapter.tabId.trim() ? storageAdapter.tabId.trim().slice(0, 64) : createTabId();
      this.secrets = { proxyApiKey: "" };
      this._lastStatsSerialized = null;
      this._lastLocalCommittedStats = null;
      this._pendingLockReconcile = Promise.resolve();
      this._reconcileQueued = false;
      this._storageSyncCleanup = null;
      this._gmStatsListenerId = null;
      this._broadcastChannel = null;
      this._pagehideCleanup = null;
      this._useBroadcastChannel = storageAdapter.broadcastChannel !== false;
      this.state = this.#load();
      this._storageWin = storageAdapter.window !== void 0 ? storageAdapter.window : globalThis.window ?? null;
      this.#bindStorageSync(this._storageWin);
      this.#bindGmStatsSync();
      this.#bindBroadcastChannel();
    }
    #notifyStatsSubscribers(statsObj) {
      for (const listener of this.statsListeners) {
        try {
          listener({ ...statsObj, confirmedAdBreakIds: [...statsObj.confirmedAdBreakIds] });
        } catch {
        }
      }
    }
    #emitBroadcast(statsObj) {
      if (!this._broadcastChannel) return;
      try {
        this._broadcastChannel.postMessage({ senderTabId: this.tabId, payload: statsObj });
      } catch {
      }
    }
    #applyIncomingStats(incomingRaw) {
      if (!incomingRaw || typeof incomingRaw !== "object") return null;
      const current = this.getStats();
      const merged = mergeStats(current, incomingRaw);
      const mergedWithLocal = this._lastLocalCommittedStats ? mergeStats(merged, this._lastLocalCommittedStats) : merged;
      const serialized = JSON.stringify(mergedWithLocal);
      if (serialized === this._lastStatsSerialized) return null;
      this._lastStatsSerialized = serialized;
      if (incomingRaw.resetGeneration > (this._lastLocalCommittedStats?.resetGeneration ?? -1)) {
        this._lastLocalCommittedStats = mergedWithLocal;
      }
      if (this._lastLocalCommittedStats && JSON.stringify(merged) !== serialized && mergedWithLocal.resetGeneration >= merged.resetGeneration) {
        this.#writeRaw(STATS_STORAGE_KEY, serialized, true);
        this.#emitBroadcast(mergedWithLocal);
      }
      this.#notifyStatsSubscribers(mergedWithLocal);
      return mergedWithLocal;
    }
    #scheduleLockedReconcile(committedSnapshot) {
      if (!this.hasStatsStorage()) return;
      this._lastLocalCommittedStats = this._lastLocalCommittedStats ? mergeStats(this._lastLocalCommittedStats, committedSnapshot) : committedSnapshot;
      const locks = typeof navigator !== "undefined" ? navigator?.locks : null;
      if (!locks || typeof locks.request !== "function") return;
      if (this._reconcileQueued) return;
      this._reconcileQueued = true;
      const run = () => {
        this._reconcileQueued = false;
        const local = this._lastLocalCommittedStats;
        if (!local) return void 0;
        return locks.request(STATS_LOCK_NAME, { mode: "exclusive" }, () => {
          const stored = this.getStats();
          const latestLocal = this._lastLocalCommittedStats || local;
          const merged = mergeStats(stored, latestLocal);
          const storedStr = JSON.stringify(stored);
          const mergedStr = JSON.stringify(merged);
          if (mergedStr !== storedStr) {
            this._lastStatsSerialized = mergedStr;
            this.#writeRaw(STATS_STORAGE_KEY, mergedStr, true);
            this.#emitBroadcast(merged);
            if (mergedStr !== JSON.stringify(latestLocal)) {
              this.#notifyStatsSubscribers(merged);
            }
          }
        });
      };
      const nextTask = this._pendingLockReconcile.then(run, run).catch(() => {
      }).finally(() => {
        if (this._pendingLockReconcile === nextTask) {
          this._pendingLockReconcile = Promise.resolve();
        }
      });
      this._pendingLockReconcile = nextTask;
    }
    flushPendingStats() {
      return this._pendingLockReconcile;
    }
    #bindGmStatsSync() {
      if (!this.gmAddValueChangeListener) return;
      try {
        this._gmStatsListenerId = this.gmAddValueChangeListener(
          STATS_STORAGE_KEY,
          (_name, _oldVal, newVal, remote) => {
            if (!remote) return;
            const incomingRaw = parseJsonObject(newVal);
            if (!incomingRaw) return;
            this.#applyIncomingStats(incomingRaw);
          }
        );
      } catch {
        this._gmStatsListenerId = null;
      }
    }
    #bindBroadcastChannel() {
      if (!this._useBroadcastChannel || !this._storageWin || typeof BroadcastChannel !== "function") return;
      try {
        const ch = new BroadcastChannel(STATS_BROADCAST_CHANNEL);
        ch.onmessage = (event) => {
          const data = event?.data;
          if (!data || data.senderTabId === this.tabId || !data.payload) return;
          this.#applyIncomingStats(data.payload);
        };
        if (typeof ch.unref === "function") ch.unref();
        this._broadcastChannel = ch;
      } catch {
        this._broadcastChannel = null;
      }
    }
    #bindStorageSync(win) {
      if (!win || typeof win.addEventListener !== "function") return;
      const onStorage = (event) => {
        if (!event || event.key !== null && event.key !== STATS_STORAGE_KEY) return;
        const incomingRaw = parseJsonObject(event.newValue);
        if (!incomingRaw && event.newValue !== null) return;
        if (incomingRaw) this.#applyIncomingStats(incomingRaw);
      };
      const onPageHide = () => {
        if (!this._lastLocalCommittedStats) return;
        const stored = this.getStats();
        const merged = mergeStats(stored, this._lastLocalCommittedStats);
        const mergedStr = JSON.stringify(merged);
        if (mergedStr !== JSON.stringify(stored)) {
          this._lastStatsSerialized = mergedStr;
          this.#writeRaw(STATS_STORAGE_KEY, mergedStr, true);
          this.#emitBroadcast(merged);
        }
      };
      try {
        win.addEventListener("storage", onStorage);
        win.addEventListener("pagehide", onPageHide);
        this._storageSyncCleanup = () => {
          try {
            win.removeEventListener?.("storage", onStorage);
          } catch {
          }
          try {
            win.removeEventListener?.("pagehide", onPageHide);
          } catch {
          }
          this._storageSyncCleanup = null;
        };
      } catch {
      }
    }
    destroy() {
      this._storageSyncCleanup?.();
      if (this._gmStatsListenerId !== null && this.gmRemoveValueChangeListener) {
        try {
          this.gmRemoveValueChangeListener(this._gmStatsListenerId);
        } catch {
        }
        this._gmStatsListenerId = null;
      }
      if (this._broadcastChannel) {
        try {
          this._broadcastChannel.close();
        } catch {
        }
        this._broadcastChannel = null;
      }
      this._reconcileQueued = false;
      this._pendingLockReconcile = Promise.resolve();
      this._lastLocalCommittedStats = null;
      this.listeners.clear();
      this.statsListeners.clear();
    }
    hasPrivateStorage() {
      return typeof this.gmGetValue === "function" && typeof this.gmSetValue === "function";
    }
    hasStatsStorage() {
      return this.hasPrivateStorage() || Boolean(this.localStorageRef);
    }
    #readRaw(key, allowLocalStorage = true) {
      if (this.hasPrivateStorage()) {
        try {
          return this.gmGetValue(key, null);
        } catch {
          if (!allowLocalStorage) return null;
        }
      }
      if (!allowLocalStorage) return null;
      try {
        return this.localStorageRef?.getItem(key) ?? null;
      } catch {
        return null;
      }
    }
    #writeRaw(key, serialized, allowLocalStorage = true) {
      if (this.hasPrivateStorage()) {
        try {
          this.gmSetValue(key, serialized);
          return;
        } catch {
          if (!allowLocalStorage) return;
        }
      }
      if (!allowLocalStorage) return;
      try {
        this.localStorageRef?.setItem(key, serialized);
      } catch {
      }
    }
    #load() {
      const rawPublicObj = parseJsonObject(this.#readRaw(STORAGE_KEY, true));
      const rawSecretObj = parseJsonObject(this.#readRaw(SECRET_STORAGE_KEY, false));
      let proxyApiKey = typeof rawSecretObj?.proxyApiKey === "string" ? rawSecretObj.proxyApiKey.trim() : "";
      const legacyKey = typeof rawPublicObj?.proxyApiKey === "string" ? rawPublicObj.proxyApiKey.trim() : "";
      const legacyMuteKeep = rawPublicObj?.noBackupMode === "mute-keep";
      if (legacyKey || legacyMuteKeep) {
        if (legacyKey && !proxyApiKey) {
          proxyApiKey = legacyKey;
        }
        if (legacyKey && this.hasPrivateStorage()) {
          this.#writeRaw(SECRET_STORAGE_KEY, JSON.stringify({ proxyApiKey }), false);
        }
        const scrubbed = sanitizePublicConfig(rawPublicObj, Boolean(proxyApiKey), {
          migrateLegacyNoBackup: true
        });
        this.#writeRaw(STORAGE_KEY, JSON.stringify(scrubbed), true);
      }
      this.secrets = { proxyApiKey };
      return sanitizePublicConfig(rawPublicObj, Boolean(proxyApiKey), {
        migrateLegacyNoBackup: true
      });
    }
    /**
     * Returns a public-safe configuration snapshot (never includes proxyApiKey).
     */
    get() {
      return { ...this.state };
    }
    /**
     * Returns the internal configuration including private credentials.
     * Intended strictly for the private userscript engine and private UI closure.
     */
    getPrivateConfig() {
      return {
        ...this.state,
        proxyApiKey: this.secrets.proxyApiKey
      };
    }
    update(patch) {
      const nextPatch = patch && typeof patch === "object" ? patch : {};
      let secretChanged = false;
      if (typeof nextPatch.proxyApiKey === "string") {
        const nextKey = nextPatch.proxyApiKey.trim();
        if (nextKey !== this.secrets.proxyApiKey) {
          secretChanged = true;
          this.secrets = { proxyApiKey: nextKey };
          if (this.hasPrivateStorage()) {
            this.#writeRaw(SECRET_STORAGE_KEY, JSON.stringify(this.secrets), false);
          }
        }
      }
      const next = sanitizePublicConfig(
        { ...this.state, ...nextPatch },
        Boolean(this.secrets.proxyApiKey)
      );
      const publicChanged = Object.keys(next).some((key) => next[key] !== this.state[key]);
      if (!publicChanged && !secretChanged) return { ...this.state };
      this.state = next;
      if (publicChanged) this.#writeRaw(STORAGE_KEY, JSON.stringify(next), true);
      for (const listener of this.listeners) {
        try {
          listener({ ...next });
        } catch {
        }
      }
      return { ...next };
    }
    reset() {
      this.secrets = { proxyApiKey: "" };
      if (this.hasPrivateStorage()) {
        this.#writeRaw(SECRET_STORAGE_KEY, JSON.stringify(this.secrets), false);
      }
      this.resetStats();
      return this.update({ ...DEFAULT_CONFIG, proxyApiKey: "" });
    }
    getStats() {
      const parsed = parseJsonObject(this.#readRaw(STATS_STORAGE_KEY, true));
      return sanitizeStats(parsed || DEFAULT_STATS);
    }
    /**
     * Records a single atomic conflict-free stats transition against the latest stored snapshot.
     * - Identified events (real Twitch ad-range keys) deduplicate across tabs and reloads.
     * - Refutations store an LWW tombstone (s=0, r+1) so concurrent confirms in other tabs survive
     *   and stale snapshots never resurrect a refuted break.
     * - Unidentified/ephemeral increments land in this instance's tabId G-Counter slot so
     *   concurrent independent increments in multiple tabs never lose updates or double-count.
     */
    recordStatEvent({ metric, eventKey = null, state = 1, delta = 1, resetGeneration = null, wasConfirmed = false } = {}) {
      if (!METRIC_KEYS.includes(metric)) return this.getStats();
      const current = this.getStats();
      if (resetGeneration !== null && toNonNegIntVal(resetGeneration) < current.resetGeneration) {
        return current;
      }
      const wallNow = Date.now();
      const supMinTs = current.compactedWatermark ? current.compactedWatermark.t + 1 : 0;
      const metricMinTs = MONOTONIC_METRICS.includes(metric) && current.metricWatermarks[metric] ? current.metricWatermarks[metric].t + 1 : 0;
      const eventTs = Math.max(wallNow, supMinTs, metricMinTs);
      const nextBase = { ...current.baseCounts };
      const nextSuppressed = { ...current.suppressedEvents };
      const nextMetric = {
        d: { ...current.metricEvents.d },
        p: { ...current.metricEvents.p },
        u: { ...current.metricEvents.u },
        f: { ...current.metricEvents.f }
      };
      const nextTabs = {};
      for (const [tid, vals] of Object.entries(current.tabCounters)) nextTabs[tid] = { ...vals };
      const cleanKey = sanitizeEventKey(eventKey);
      if (!cleanKey && current.tabCompactedWatermark && compareTabOrder(this.tabId, current.tabCompactedWatermark) <= 0) {
        const wmOrder = parseTabOrder(current.tabCompactedWatermark);
        this.tabId = createTabId(Math.max(wallNow, wmOrder.ts + 1));
      }
      if (metric === "s") {
        if (cleanKey) {
          const prev = nextSuppressed[cleanKey];
          if (state === 0) {
            if (prev && prev.s === 0) return current;
            if (!prev && wasConfirmed && nextBase.s > 0) {
              nextBase.s = Math.max(0, nextBase.s - 1);
            } else if (!prev && !wasConfirmed) {
              return current;
            }
            nextSuppressed[cleanKey] = { s: 0, r: (prev?.r || (wasConfirmed ? 1 : 0)) + 1, t: eventTs };
          } else {
            if (prev) return current;
            nextSuppressed[cleanKey] = { s: 1, r: 1, t: eventTs };
          }
        } else {
          const curTab = nextTabs[this.tabId] || emptyCounts();
          if (state === 0) {
            if (curTab.s > 0) curTab.s = Math.max(0, curTab.s - Math.max(1, toNonNegIntVal(delta)));
            else nextBase.s = Math.max(0, nextBase.s - Math.max(1, toNonNegIntVal(delta)));
          } else {
            curTab.s += Math.max(1, toNonNegIntVal(delta));
          }
          nextTabs[this.tabId] = curTab;
        }
      } else if (cleanKey) {
        if (Object.prototype.hasOwnProperty.call(nextMetric[metric], cleanKey)) return current;
        nextMetric[metric][cleanKey] = eventTs;
      } else {
        const curTab = nextTabs[this.tabId] || emptyCounts();
        curTab[metric] += Math.max(1, toNonNegIntVal(delta));
        nextTabs[this.tabId] = curTab;
      }
      const next = buildStatsObject({
        baseCounts: nextBase,
        suppressedEvents: nextSuppressed,
        metricEvents: nextMetric,
        metricWatermarks: current.metricWatermarks,
        tabCounters: nextTabs,
        tabCompactedWatermark: current.tabCompactedWatermark,
        compactedWatermark: current.compactedWatermark,
        resetGeneration: current.resetGeneration,
        lastUpdatedAt: eventTs
      });
      const serialized = JSON.stringify(next);
      if (serialized === this._lastStatsSerialized) return next;
      this._lastStatsSerialized = serialized;
      this.#writeRaw(STATS_STORAGE_KEY, serialized, true);
      this.#emitBroadcast(next);
      this.#scheduleLockedReconcile(next);
      return next;
    }
    saveStats(statsPatch, { mode = "merge" } = {}) {
      const current = this.getStats();
      const patch = statsPatch && typeof statsPatch === "object" ? statsPatch : {};
      const now = Number.isFinite(Number(patch.lastUpdatedAt)) && Number(patch.lastUpdatedAt) >= 0 ? Math.floor(Number(patch.lastUpdatedAt)) : Date.now();
      const candidate = sanitizeStats({ ...patch, lastUpdatedAt: now });
      const next = mode === "replace" ? candidate : mergeStats(current, candidate);
      const serialized = JSON.stringify(next);
      if (serialized === this._lastStatsSerialized) {
        return next;
      }
      this._lastStatsSerialized = serialized;
      this.#writeRaw(STATS_STORAGE_KEY, serialized, true);
      this.#emitBroadcast(next);
      this.#scheduleLockedReconcile(next);
      return next;
    }
    resetStats() {
      const current = this.getStats();
      const next = sanitizeStats({
        ...DEFAULT_STATS,
        confirmedAdBreakIds: [],
        resetGeneration: current.resetGeneration + 1,
        lastUpdatedAt: Date.now()
      });
      const serialized = JSON.stringify(next);
      this._lastStatsSerialized = serialized;
      this.#writeRaw(STATS_STORAGE_KEY, serialized, true);
      this.#emitBroadcast(next);
      this.#scheduleLockedReconcile(next);
      this.#notifyStatsSubscribers(next);
      return next;
    }
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }
    subscribeStats(listener) {
      this.statsListeners.add(listener);
      return () => this.statsListeners.delete(listener);
    }
  };

  // src/core/logger.js
  var PREFIX = "[TwitchAdblock]";
  var REDACTED = "[REDACTED]";
  var SENSITIVE_KEY_REGEX = /^(authorization|x-api-key|api[-_]?key|proxy[-_]?api[-_]?key|token|access[-_]?token|oauth|sig|signature|cookie|set-cookie|secret|password|session|session[-_]?id|key|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)$/i;
  var SENSITIVE_PARAM_NAME_REGEX = /^(?:token|sig|signature|key|api[-_]?key|apikey|access[-_]?token|oauth|session|session[-_]?id|auth|secret|password|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)$/i;
  var URL_MATCH_REGEX = /https?:\/\/[^\s"'<>]+/gi;
  var URL_CREDENTIALS_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g;
  var RELATIVE_PLAYLIST_TOKEN_REGEX = /(\/v1\/playlist\/)([^/?#\s"']+?)(\.m3u8)?(?=[?#\s"']|$)/gi;
  var SENSITIVE_PATH_PREFIX_REGEX = /^(?:did|uid|aid|sid|tcor|pid|user|users|user[-_]?id|device[-_]?id|session|session[-_]?id|token|auth|key|secret|sig|signature)$/i;
  var PATH_KEY_VALUE_SECRET_REGEX = /(?:^|[;,&])(?:token|sig|signature|key|api[-_]?key|apikey|access[-_]?token|oauth|session|session[-_]?id|auth|secret|password|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)=/i;
  var QUERY_PARAM_REGEX = /([?&#])([^=&#\s"']+)=([^&#\s"']*)/g;
  var JSON_SECRET_KEY_REGEX = /(["'](?:Cookie|Set-Cookie|Authorization|X-Api-Key|api[-_]?key|proxy[-_]?api[-_]?key|proxyApiKey|token|access[-_]?token|oauth|sig|signature|secret|password|session[-_]?id|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)["']\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi;
  var COOKIE_HEADER_REGEX = /\b((?:Cookie|Set-Cookie)\s*[:=]\s*)([^\r\n]+)/gi;
  var HEADER_SECRET_REGEX = /\b((?:Authorization|X-Api-Key)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]+)/gi;
  var BEARER_OAUTH_REGEX = /\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
  var LOCAL_USER_PATH_REGEX = /((?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/))([^\\/\s"')]+)(?=[\\/\s"')])/gi;
  var EXTENSION_ORIGIN_ID_REGEX = /\b((?:chrome|moz|safari-web)-extension:\/\/)([^/\s:"')]+)/gi;
  var EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
  var IPV4_CANDIDATE_REGEX = /(?<![A-Za-z0-9/_.-])((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?![0-9.])/g;
  var IPV6_BRACKETED_REGEX = /\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?:%[A-Za-z0-9._-]+)?\]/g;
  var IPV6_FULL_REGEX = /(?<![0-9a-fA-F:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*|(?:[0-9a-fA-F]{1,4}:){1,7}:|::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4})(?![0-9a-fA-F:])/g;
  function redactSingleUrl(rawUrl) {
    const qIdx = rawUrl.search(/[?#]/);
    const base = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const suffix = qIdx === -1 ? "" : rawUrl.slice(qIdx);
    const match = base.match(/^(https?:\/\/)([^/]+)(.*)$/i);
    if (!match) return rawUrl;
    const scheme = match[1];
    const authority = match[2].replace(/^([^@\s]+):([^@\s]+)@/, `${REDACTED}@`);
    const path = match[3];
    const segments = path.split("/");
    const redactedSegments = segments.map((seg, idx) => {
      if (!seg || seg === REDACTED) return seg;
      const isV1PlaylistPayload = idx >= 2 && segments[idx - 2]?.toLowerCase() === "v1" && segments[idx - 1]?.toLowerCase() === "playlist";
      const extMatch = seg.match(/(\.(?:m3u8|ts|m4s))$/i);
      const ext = extMatch ? extMatch[1] : "";
      const stem = ext ? seg.slice(0, -ext.length) : seg;
      if (stem === REDACTED) return seg;
      const decoded = decodeBounded(stem, MAX_DECODE_DEPTH, false);
      const prevSegment = idx >= 1 ? segments[idx - 1] || "" : "";
      const isAfterSensitivePrefix = idx >= 1 && matchesWithBoundedDecode(prevSegment, SENSITIVE_PATH_PREFIX_REGEX, MAX_DECODE_DEPTH, false);
      const isSensitive = isV1PlaylistPayload || isAfterSensitivePrefix || stem.length >= 32 || decoded.length >= 32 || PATH_KEY_VALUE_SECRET_REGEX.test(decoded);
      return isSensitive ? `${REDACTED}${ext}` : seg;
    });
    return `${scheme}${authority}${redactedSegments.join("/")}${suffix}`;
  }
  var MAX_DECODE_DEPTH = 3;
  function decodeBounded(value, maxDepth = MAX_DECODE_DEPTH, plusAsSpace = false) {
    let current = value;
    for (let i = 0; i < maxDepth; i++) {
      let next;
      try {
        next = decodeURIComponent(plusAsSpace ? current.replace(/\+/g, " ") : current);
      } catch {
        break;
      }
      if (next === current) break;
      current = next;
    }
    return current;
  }
  function matchesWithBoundedDecode(value, regex, maxDepth = MAX_DECODE_DEPTH, plusAsSpace = false) {
    if (!value) return false;
    if (regex.test(value)) return true;
    let current = value;
    for (let i = 0; i < maxDepth; i++) {
      let next;
      try {
        next = decodeURIComponent(plusAsSpace ? current.replace(/\+/g, " ") : current);
      } catch {
        break;
      }
      if (next === current) break;
      current = next;
      if (regex.test(current)) return true;
    }
    return false;
  }
  function redactStringInternal(input, depth = 0) {
    if (typeof input !== "string" || input.length === 0) return input;
    return input.replace(URL_CREDENTIALS_REGEX, `$1${REDACTED}@`).replace(URL_MATCH_REGEX, redactSingleUrl).replace(RELATIVE_PLAYLIST_TOKEN_REGEX, `$1${REDACTED}$3`).replace(QUERY_PARAM_REGEX, (full, sep, rawName, rawValue) => {
      if (matchesWithBoundedDecode(rawName, SENSITIVE_PARAM_NAME_REGEX, MAX_DECODE_DEPTH, true)) {
        return `${sep}${rawName}=${REDACTED}`;
      }
      if (rawValue && rawValue !== REDACTED && depth < MAX_DECODE_DEPTH) {
        let candidate = rawValue;
        for (let step = depth + 1; step <= MAX_DECODE_DEPTH; step++) {
          let next;
          try {
            next = decodeURIComponent(candidate.replace(/\+/g, " "));
          } catch {
            break;
          }
          if (next === candidate) break;
          candidate = next;
          const redactedCandidate = redactStringInternal(candidate, step);
          if (redactedCandidate !== candidate) {
            return `${sep}${rawName}=${REDACTED}`;
          }
        }
      }
      return full;
    }).replace(JSON_SECRET_KEY_REGEX, `$1"${REDACTED}"`).replace(COOKIE_HEADER_REGEX, `$1${REDACTED}`).replace(HEADER_SECRET_REGEX, `$1${REDACTED}`).replace(BEARER_OAUTH_REGEX, `$1 ${REDACTED}`).replace(LOCAL_USER_PATH_REGEX, `$1${REDACTED}`).replace(EXTENSION_ORIGIN_ID_REGEX, `$1${REDACTED}`).replace(EMAIL_REGEX, REDACTED).replace(IPV6_BRACKETED_REGEX, `[${REDACTED}]`).replace(IPV6_FULL_REGEX, REDACTED).replace(IPV4_CANDIDATE_REGEX, REDACTED);
  }
  function redactString(input) {
    if (typeof input !== "string" || input.length === 0) return input;
    const trimmed = input.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object") {
          return JSON.stringify(redactInner(parsed, /* @__PURE__ */ new WeakSet()));
        }
      } catch {
      }
    }
    return redactStringInternal(input, 0);
  }
  function redactInner(value, seen) {
    if (value === null || value === void 0) return value;
    const t = typeof value;
    if (t === "string") return redactString(value);
    if (t === "number" || t === "boolean" || t === "bigint") return value;
    if (t === "symbol" || t === "function") return String(value);
    if (value instanceof URL) {
      return redactString(value.href);
    }
    if (value instanceof Error) {
      return {
        name: value.name || "Error",
        message: redactString(String(value.message ?? "")),
        ...typeof value.stack === "string" ? { stack: redactString(value.stack) } : {}
      };
    }
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => redactInner(item, seen));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_REGEX.test(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redactInner(val, seen);
      }
    }
    return out;
  }
  function redactSensitiveData(value) {
    try {
      return redactInner(value, /* @__PURE__ */ new WeakSet());
    } catch {
      return "[REDACTION_ERROR]";
    }
  }
  var Logger = class {
    /**
     * @param {object} [options]
     * @param {number} [options.maxEntries]
     * @param {number} [options.maxBytes]
     * @param {() => boolean} [options.isDebugEnabled]
     */
    constructor({ maxEntries = 2e3, maxBytes = 4 * 1024 * 1024, isDebugEnabled = () => false } = {}) {
      this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 2e3;
      this.maxBytes = Number.isFinite(maxBytes) ? Math.max(1024, Math.floor(maxBytes)) : 4 * 1024 * 1024;
      this.bufferBytes = 0;
      this.isDebugEnabled = isDebugEnabled;
      this.buffer = [];
      this.droppedEntries = 0;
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
      const safeScope = redactString(String(scope ?? "Core"));
      const safeMessage = redactString(String(message ?? ""));
      const safeData = data !== void 0 ? redactSensitiveData(data) : void 0;
      const formatted = `${PREFIX}[${level}][${safeScope}] ${safeMessage}`;
      if (safeData !== void 0) {
        consoleFn(formatted, safeData);
      } else {
        consoleFn(formatted);
      }
      const entry = {
        timestamp,
        level,
        scope: safeScope,
        message: safeData !== void 0 ? `${safeMessage} ${safeStringify(safeData)}` : safeMessage
      };
      const storedLine = `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`;
      const entryBytes = new TextEncoder().encode(storedLine).byteLength;
      if (entryBytes > this.maxBytes) {
        this.droppedEntries += 1;
        return;
      }
      while (this.buffer.length >= this.maxEntries || this.bufferBytes + entryBytes > this.maxBytes) {
        const removed = this.buffer.shift();
        if (!removed) break;
        this.bufferBytes -= new TextEncoder().encode(
          `${removed.timestamp} [${removed.level}][${removed.scope}] ${removed.message}`
        ).byteLength;
        this.droppedEntries += 1;
      }
      this.buffer.push(entry);
      this.bufferBytes += entryBytes;
    }
    getEntries() {
      return [...this.buffer];
    }
    exportText() {
      return this.buffer.map((entry) => `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`).join("\n");
    }
    exportDiagnosticReport({ version = "unknown", buildId = "unknown", browser = "unknown", manager = "not exposed" } = {}) {
      const entries = this.getEntries();
      const timestamps = entries.map((entry) => entry.timestamp).filter(Boolean).sort();
      const start = timestamps[0] ?? "keine Eintr\xE4ge";
      const end = timestamps.at(-1) ?? "keine Eintr\xE4ge";
      const header = [
        "[Twitch Adblock \u2013 Debug-Logbericht]",
        `Produktversion: ${redactString(String(version))}`,
        `Build-Kennung: ${redactString(String(buildId))}`,
        `Browser: ${redactString(String(browser))}`,
        `Userscript-Manager: ${redactString(String(manager))}`,
        `Kopiert am: ${(/* @__PURE__ */ new Date()).toISOString()}`,
        `Protokollzeitraum: ${start} bis ${end}`,
        `Gespeicherte Eintr\xE4ge: ${entries.length}`,
        `Gespeicherte Logdaten: ${this.bufferBytes} Bytes / ${this.maxBytes} Bytes (maximal ${this.maxEntries} Eintr\xE4ge)`,
        `Verworfene \xE4ltere Eintr\xE4ge: ${this.droppedEntries}`,
        "--- Logs (chronologisch; DEBUG nur bei aktiviertem Debug Logging) ---"
      ];
      return [...header, ...entries.map((entry) => `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`)].join("\n");
    }
    clear() {
      this.buffer.length = 0;
      this.bufferBytes = 0;
    }
  };
  function safeStringify(value) {
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value);
    } catch {
      return "[Unserializable]";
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
  function extractChannelFromUrl(url) {
    if (typeof url === "string") {
      const match = url.match(/\/api\/(?:v\d+\/)?channel\/hls\/([a-z0-9_]{1,25})\.m3u8/i);
      if (match) {
        return match[1].toLowerCase();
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
        return next.toLowerCase().includes(",live");
      }
      if (!next.startsWith("#")) {
        return false;
      }
    }
    return false;
  }
  function isLlhlsTrailingTag(line) {
    return line.startsWith("#EXT-X-PART:") || line.startsWith("#EXT-X-PRELOAD-HINT:") || line.startsWith("#EXT-X-RENDITION-REPORT:");
  }
  function isPlaylistTrailingMetadataTag(line) {
    return line.startsWith("#EXT-X-DATERANGE:") || line.startsWith("#EXT-X-SERVER-CONTROL:") || line.startsWith("#EXT-X-PART-INF:") || line.startsWith("#EXT-X-SKIP:") || line.startsWith("#EXT-X-TWITCH-") && !line.startsWith("#EXT-X-TWITCH-PREFETCH:");
  }
  function parseMediaPlaylist(manifest) {
    const lines = manifest.split(/\r?\n/);
    const headers = [];
    const segments = [];
    const trailingTags = [];
    const orphanedSegmentTags = [];
    const footers = [];
    let pendingTags = [];
    let mediaSequence = 0;
    let hasExplicitMediaSequence = false;
    let hasInvalidMediaSequence = false;
    let discontinuitySequence = 0;
    let hasExplicitDiscontinuitySequence = false;
    let hasInvalidDiscontinuitySequence = false;
    let targetDuration = null;
    let hasInvalidTargetDuration = false;
    let seenFirstSegment = false;
    let inAdRange = false;
    let seenAdSegmentInRange = false;
    let adRangeRemainingSec = null;
    let adRangeEndMs = null;
    let adTagLines = 0;
    const adRangeIds = [];
    let prevSegmentByteRange = null;
    let sawTrailingPrefetchInPending = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === "") continue;
      if (line.startsWith("#EXT-X-TARGETDURATION:")) {
        const rawVal = (line.split(":")[1] ?? "").trim();
        const parsedDur = Number(rawVal);
        if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsedDur) || parsedDur <= 0) {
          hasInvalidTargetDuration = true;
        } else {
          targetDuration = parsedDur;
        }
        if (!seenFirstSegment) {
          headers.push(line);
        }
        continue;
      }
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        hasExplicitMediaSequence = true;
        const rawVal = (line.split(":")[1] ?? "").trim();
        const parsedSeq = Number(rawVal);
        if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsedSeq) || parsedSeq < 0) {
          hasInvalidMediaSequence = true;
        } else {
          mediaSequence = parsedSeq;
        }
        if (!seenFirstSegment) {
          headers.push(line);
        }
        continue;
      }
      if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
        hasExplicitDiscontinuitySequence = true;
        const rawVal = (line.split(":")[1] ?? "").trim();
        const parsedDisc = Number(rawVal);
        if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsedDisc) || parsedDisc < 0) {
          hasInvalidDiscontinuitySequence = true;
        } else {
          discontinuitySequence = parsedDisc;
        }
        if (!seenFirstSegment) {
          headers.push(line);
        } else {
          pendingTags.push(line);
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
          const idMatch = line.match(/\bID="([^"]+)"/i);
          if (idMatch && !adRangeIds.includes(idMatch[1])) {
            adRangeIds.push(idMatch[1]);
          }
          const isQuartile = /twitch-ad-quartile|X-TV-TWITCH-AD-QUARTILE/i.test(line);
          const durMatch = line.match(/(?:PLANNED-DURATION|DURATION)=([0-9.]+)/i);
          const parsedDur = durMatch ? Number.parseFloat(durMatch[1]) : null;
          const startMatch = line.match(/\bSTART-DATE="([^"]+)"/i);
          const endMatch = line.match(/\bEND-DATE="([^"]+)"/i);
          const startMs = startMatch ? Date.parse(startMatch[1]) : NaN;
          const endMs = endMatch ? Date.parse(endMatch[1]) : Number.isFinite(startMs) && Number.isFinite(parsedDur) ? startMs + parsedDur * 1e3 : NaN;
          if (!inAdRange) {
            inAdRange = true;
            seenAdSegmentInRange = false;
            adRangeRemainingSec = Number.isFinite(parsedDur) ? parsedDur : null;
            adRangeEndMs = Number.isFinite(endMs) ? endMs : null;
          } else if (!isQuartile) {
            if (Number.isFinite(parsedDur) && (adRangeRemainingSec === null || parsedDur > adRangeRemainingSec)) {
              adRangeRemainingSec = parsedDur;
            }
            if (Number.isFinite(endMs) && (adRangeEndMs === null || endMs > adRangeEndMs)) {
              adRangeEndMs = endMs;
            }
          }
          continue;
        }
        if (line.startsWith("#EXT-X-SCTE35-OUT")) {
          inAdRange = true;
          seenAdSegmentInRange = false;
          adRangeRemainingSec = null;
          adRangeEndMs = null;
          continue;
        }
        if (line.startsWith("#EXT-X-SCTE35-IN")) {
          inAdRange = false;
          seenAdSegmentInRange = false;
          adRangeRemainingSec = null;
          adRangeEndMs = null;
          continue;
        }
        if (line.startsWith("#EXT-X-TWITCH-PREFETCH:")) {
          sawTrailingPrefetchInPending = true;
          if (inAdRange || lineContainsAdTag(line)) {
            if (pendingTags.length > 0 && pendingTags[pendingTags.length - 1].startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
              pendingTags.pop();
            }
            continue;
          }
        }
        if (line.startsWith("#EXT-X-DISCONTINUITY") && inAdRange && seenAdSegmentInRange) {
          if (nextSegmentLooksLive(lines, i)) {
            inAdRange = false;
            seenAdSegmentInRange = false;
            adRangeRemainingSec = null;
            adRangeEndMs = null;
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
      const segPdtTag = pendingTags.find((t) => t.startsWith("#EXT-X-PROGRAM-DATE-TIME:"));
      const segPdtParsed = segPdtTag ? Date.parse(segPdtTag.slice(25).trim()) : NaN;
      const segPdtMs = Number.isFinite(segPdtParsed) ? segPdtParsed : null;
      if (inAdRange && !tagHasAd && !lineContainsAdTag(line) && segPdtMs !== null && adRangeEndMs !== null && segPdtMs >= adRangeEndMs + 500) {
        inAdRange = false;
        seenAdSegmentInRange = false;
        adRangeRemainingSec = null;
        adRangeEndMs = null;
      }
      const isAd = inAdRange || tagHasAd || lineContainsAdTag(line);
      if (isAd && inAdRange) {
        seenAdSegmentInRange = true;
        if (typeof adRangeRemainingSec === "number" && Number.isFinite(adRangeRemainingSec)) {
          const extinfLine = pendingTags.find((t) => t.startsWith("#EXTINF:"));
          const segDur = extinfLine ? Number.parseFloat(extinfLine.slice(8).split(",")[0]) : 0;
          if (Number.isFinite(segDur) && segDur > 0) {
            adRangeRemainingSec -= segDur;
            if (adRangeRemainingSec <= 0.05) {
              inAdRange = false;
              seenAdSegmentInRange = false;
              adRangeRemainingSec = null;
            }
          }
        }
      }
      const cleanTags = pendingTags.filter((tag) => !lineContainsAdTag(tag) || tag.startsWith("#EXTINF:")).map((tag) => {
        if (tag.startsWith("#EXTINF:") && lineContainsAdTag(tag)) {
          const commaIdx = tag.indexOf(",");
          return commaIdx !== -1 ? `${tag.slice(0, commaIdx + 1)}live` : tag;
        }
        return tag;
      });
      const extinfTag = cleanTags.find((t) => t.startsWith("#EXTINF:"));
      const durRaw = extinfTag ? extinfTag.slice(8).split(",")[0].trim() : "";
      const duration = /^\d+(?:\.\d+)?$/.test(durRaw) ? Number(durRaw) : null;
      const pdtTag = cleanTags.find((t) => t.startsWith("#EXT-X-PROGRAM-DATE-TIME:"));
      const pdtParsed = pdtTag ? Date.parse(pdtTag.slice(25).trim()) : NaN;
      const pdtMs = Number.isFinite(pdtParsed) ? pdtParsed : null;
      const brTag = cleanTags.find((t) => t.startsWith("#EXT-X-BYTERANGE:"));
      let byteRange = null;
      let resolvedByteRangeTag = null;
      let hasUnresolvedImplicitByterange = false;
      if (brTag) {
        const brMatch = brTag.slice(17).trim().match(/^(\d+)(?:@(\d+))?$/);
        if (brMatch) {
          const brLen = Number(brMatch[1]);
          const isExplicit = brMatch[2] !== void 0;
          const brOffset = isExplicit ? Number(brMatch[2]) : prevSegmentByteRange && prevSegmentByteRange.uri === line ? prevSegmentByteRange.endOffset : null;
          if (brLen > 0 && brOffset !== null) {
            prevSegmentByteRange = { uri: line, endOffset: brOffset + brLen };
            byteRange = `${brLen}@${brOffset}`;
            if (!isExplicit) {
              resolvedByteRangeTag = `#EXT-X-BYTERANGE:${brLen}@${brOffset}`;
            }
          } else {
            prevSegmentByteRange = null;
            byteRange = `${brLen}@seg${segments.length}`;
            hasUnresolvedImplicitByterange = true;
          }
        } else {
          prevSegmentByteRange = null;
        }
      } else {
        prevSegmentByteRange = null;
      }
      segments.push({
        tags: cleanTags,
        uri: line,
        isAd,
        duration,
        pdtMs,
        byteRange,
        resolvedByteRangeTag,
        hasUnresolvedImplicitByterange
      });
      pendingTags = [];
      sawTrailingPrefetchInPending = false;
    }
    const hasRetainedLlhlsTrailingTag = pendingTags.some((t) => isLlhlsTrailingTag(t) && !lineContainsAdTag(t));
    const hasTrailingPartOrPrefetch = sawTrailingPrefetchInPending || pendingTags.some((t) => t.startsWith("#EXT-X-TWITCH-PREFETCH:") || isLlhlsTrailingTag(t));
    for (const tag of pendingTags) {
      if (isLlhlsTrailingTag(tag) && !lineContainsAdTag(tag)) {
        trailingTags.push(tag);
      } else if (isPlaylistTrailingMetadataTag(tag) && !lineContainsAdTag(tag)) {
        trailingTags.push(tag);
      } else if (hasTrailingPartOrPrefetch && (tag.startsWith("#EXT-X-PROGRAM-DATE-TIME:") || tag === "#EXT-X-DISCONTINUITY")) {
        if (!inAdRange && hasRetainedLlhlsTrailingTag) {
          trailingTags.push(tag);
        }
        continue;
      } else if (!tag.startsWith("#EXT-X-TWITCH-PREFETCH:") && !lineContainsAdTag(tag)) {
        orphanedSegmentTags.push(tag);
      }
    }
    const adSegments = segments.reduce((count, seg) => count + (seg.isAd ? 1 : 0), 0);
    return {
      headers,
      segments,
      trailingTags,
      adRangeActiveAtEnd: inAdRange,
      trailingAdPartialCount: inAdRange ? trailingTags.filter((tag) => tag.startsWith("#EXT-X-PART:")).length : 0,
      orphanedSegmentTags,
      footers,
      mediaSequence,
      hasExplicitMediaSequence,
      discontinuitySequence,
      hasExplicitDiscontinuitySequence,
      targetDuration,
      hasInvalidTargetDuration,
      hasInvalidMediaSequence,
      hasInvalidDiscontinuitySequence,
      adTagLines,
      adSegments,
      adRangeIds
    };
  }
  function inspectMediaAds(manifest, parsedPrimary = null) {
    const parsed = parsedPrimary || parseMediaPlaylist(manifest);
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
    return line.startsWith("#EXTINF:") || line.startsWith("#EXT-X-PROGRAM-DATE-TIME:") || line.startsWith("#EXT-X-DISCONTINUITY") || line.startsWith("#EXT-X-BYTERANGE:") || line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-MAP:") || line.startsWith("#EXT-X-PART:") || line.startsWith("#EXT-X-PRELOAD-HINT:") || line === "#EXT-X-GAP";
  }
  function validateMediaPlaylist(manifest) {
    if (typeof manifest !== "string") {
      return { valid: false, reason: "not-a-string", segmentCount: 0 };
    }
    const firstNonEmpty = manifest.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
    if (firstNonEmpty !== "#EXTM3U") {
      return { valid: false, reason: "missing-extm3u", segmentCount: 0 };
    }
    const parsed = parseMediaPlaylist(manifest);
    if (parsed.hasInvalidTargetDuration || parsed.targetDuration === null) {
      return { valid: false, reason: "invalid-target-duration", segmentCount: parsed.segments.length };
    }
    if (parsed.hasInvalidMediaSequence || parsed.hasInvalidDiscontinuitySequence) {
      return { valid: false, reason: "invalid-sequence-tag", segmentCount: parsed.segments.length };
    }
    if (parsed.orphanedSegmentTags.length > 0) {
      return { valid: false, reason: "orphaned-segment-tags", segmentCount: parsed.segments.length };
    }
    if (parsed.segments.length === 0) {
      return { valid: false, reason: "no-segments", segmentCount: 0 };
    }
    for (const seg of parsed.segments) {
      if (!seg.uri || seg.uri.startsWith("#")) {
        return { valid: false, reason: "invalid-segment-uri", segmentCount: parsed.segments.length };
      }
      const extinf = seg.tags.find((t) => t.startsWith("#EXTINF:"));
      if (!extinf) {
        return { valid: false, reason: "missing-extinf", segmentCount: parsed.segments.length };
      }
      const rawDur = extinf.slice(8).split(",")[0].trim();
      const dur = Number(rawDur);
      if (!/^\d+(?:\.\d+)?$/.test(rawDur) || !Number.isFinite(dur) || dur < 0) {
        return { valid: false, reason: "invalid-extinf-duration", segmentCount: parsed.segments.length };
      }
      const byterange = seg.tags.find((t) => t.startsWith("#EXT-X-BYTERANGE:"));
      if (byterange) {
        const brVal = byterange.slice(17).trim();
        if (!/^\d+(?:@\d+)?$/.test(brVal)) {
          return { valid: false, reason: "invalid-byterange", segmentCount: parsed.segments.length };
        }
      }
    }
    return { valid: true, reason: null, segmentCount: parsed.segments.length };
  }
  function markAdSegmentsAsGaps(manifest, { parsedPrimary = null, primaryBaseUrl = null } = {}) {
    if (typeof manifest !== "string") return { ok: false, reason: "not-a-string" };
    const parsed = parsedPrimary || parseMediaPlaylist(manifest);
    if (parsed.adSegments <= 0 && (parsed.trailingAdPartialCount || 0) <= 0 || parsed.segments.length === 0) {
      return { ok: false, reason: "no-classified-ad-segments" };
    }
    if (!validateMediaPlaylist(manifest).valid) return { ok: false, reason: "invalid-primary-playlist" };
    const headers = [...parsed.headers];
    const versionIndex = headers.findIndex((line) => line.startsWith("#EXT-X-VERSION:"));
    if (versionIndex < 0) {
      const extm3uIndex = headers.findIndex((line) => line.trim() === "#EXTM3U");
      headers.splice(extm3uIndex >= 0 ? extm3uIndex + 1 : 0, 0, "#EXT-X-VERSION:6");
    } else {
      const version = Number(headers[versionIndex].slice("#EXT-X-VERSION:".length));
      if (!Number.isInteger(version) || version < 1) return { ok: false, reason: "invalid-playlist-version" };
      if (version < 6) headers[versionIndex] = "#EXT-X-VERSION:6";
    }
    const lines = [...headers];
    let gapMarkedCount = 0;
    let gapMarkedPartCount = 0;
    for (const segment of parsed.segments) {
      const tags = segment.tags.map((tag) => {
        if (segment.isAd && tag.startsWith("#EXTINF:")) {
          const duration = tag.slice("#EXTINF:".length).split(",")[0].trim();
          return `#EXTINF:${duration},`;
        }
        if (segment.isAd && tag.startsWith("#EXT-X-PART:")) {
          gapMarkedPartCount += 1;
          return /(?:^|,)GAP=/i.test(tag) ? tag.replace(/(^|,)GAP=(?:YES|NO)(?=,|$)/i, "$1GAP=YES") : `${tag},GAP=YES`;
        }
        if (tag.startsWith("#EXT-X-MAP:") || tag.startsWith("#EXT-X-KEY:")) {
          return resolveTagUriAttribute(tag, primaryBaseUrl);
        }
        return tag;
      });
      if (segment.isAd) {
        if (!tags.includes("#EXT-X-GAP")) tags.push("#EXT-X-GAP");
        gapMarkedCount += 1;
      }
      lines.push(...tags, segment.uri);
    }
    for (const tag of parsed.trailingTags) {
      if (parsed.adRangeActiveAtEnd && tag.startsWith("#EXT-X-PRELOAD-HINT:") && /(?:^|[:,])TYPE=PART(?:,|$)/i.test(tag)) {
        continue;
      }
      if (parsed.adRangeActiveAtEnd && tag.startsWith("#EXT-X-PART:")) {
        const gapPart = /(?:^|,)GAP=/i.test(tag) ? tag.replace(/(^|,)GAP=(?:YES|NO)(?=,|$)/i, "$1GAP=YES") : `${tag},GAP=YES`;
        lines.push(gapPart);
        gapMarkedPartCount += 1;
        continue;
      }
      lines.push(tag);
    }
    lines.push(...parsed.footers);
    const gapManifest = `${lines.join("\n")}
`;
    const validation = validateMediaPlaylist(gapManifest);
    if (!validation.valid || validation.segmentCount !== parsed.segments.length) {
      return { ok: false, reason: "gap-playlist-validation-failed" };
    }
    return { ok: true, manifest: gapManifest, gapMarkedCount, gapMarkedPartCount, reason: "known-ad-segments-marked-as-gaps" };
  }
  function resolveAbsoluteUri(rawUri, baseUrl) {
    if (typeof rawUri !== "string" || !rawUri) return rawUri;
    if (!baseUrl) return rawUri;
    try {
      return new URL(rawUri, baseUrl).href;
    } catch {
      return rawUri;
    }
  }
  function resolveTagUriAttribute(tag, baseUrl) {
    if (!baseUrl || typeof tag !== "string") return tag;
    if (!tag.startsWith("#EXT-X-MAP:") && !tag.startsWith("#EXT-X-KEY:")) return tag;
    return tag.replace(/URI="([^"]+)"/, (_m, rawUri) => `URI="${resolveAbsoluteUri(rawUri, baseUrl)}"`);
  }
  function rewriteMediaPlaylist(manifest, {
    strictMode = true,
    primaryBaseUrl = null,
    parsedPrimary = null
  } = {}) {
    const primary = parsedPrimary || parseMediaPlaylist(manifest);
    if (primary.segments.length === 0 || primary.adSegments === 0 || !strictMode) {
      return {
        manifest,
        usedSafeFallback: false,
        fallbackReason: null,
        stats: {
          totalSegments: primary.segments.length,
          adSegmentsBefore: primary.adSegments,
          liveSegmentsBefore: primary.segments.length - primary.adSegments,
          swappedCount: 0,
          strippedCount: 0,
          remainingSegments: primary.segments.length
        }
      };
    }
    const liveSegmentsBefore = primary.segments.length - primary.adSegments;
    if (liveSegmentsBefore === 0) {
      return {
        manifest,
        usedSafeFallback: true,
        fallbackReason: "empty-strict-playlist-prevented",
        stats: {
          totalSegments: primary.segments.length,
          adSegmentsBefore: primary.adSegments,
          liveSegmentsBefore: 0,
          swappedCount: 0,
          strippedCount: 0,
          remainingSegments: primary.segments.length
        }
      };
    }
    let headerMapTag = null;
    let headerKeyTag = null;
    for (const h of primary.headers) {
      if (h.startsWith("#EXT-X-MAP:")) {
        headerMapTag = resolveTagUriAttribute(h, primaryBaseUrl);
      } else if (h.startsWith("#EXT-X-KEY:")) {
        const m = h.match(/METHOD=([^,\s]+)/i);
        headerKeyTag = m && m[1].toUpperCase() === "NONE" ? null : resolveTagUriAttribute(h, primaryBaseUrl);
      }
    }
    let currentMapTag = headerMapTag;
    let currentKeyTag = headerKeyTag;
    let carriedMapTag = null;
    let carriedKeyTag = null;
    let carriedKeyReset = false;
    let seenKeptLive = false;
    let strippedMiddleSegment = false;
    let leadingStripped = 0;
    let leadingDiscontinuitiesStripped = 0;
    let strippedCount = 0;
    const outputSegments = [];
    for (const segment of primary.segments) {
      let segHadMap = false;
      let segHadKey = false;
      for (const t of segment.tags) {
        if (t.startsWith("#EXT-X-MAP:")) {
          currentMapTag = resolveTagUriAttribute(t, primaryBaseUrl);
          segHadMap = true;
        } else if (t.startsWith("#EXT-X-KEY:")) {
          const km = t.match(/METHOD=([^,\s]+)/i);
          const prevKey = currentKeyTag;
          currentKeyTag = km && km[1].toUpperCase() === "NONE" ? null : resolveTagUriAttribute(t, primaryBaseUrl);
          segHadKey = true;
          if (segment.isAd && !seenKeptLive) {
            carriedKeyTag = currentKeyTag;
            carriedKeyReset = currentKeyTag === null && (prevKey !== null || headerKeyTag !== null);
          }
        }
      }
      if (segment.isAd) {
        strippedCount += 1;
        if (!seenKeptLive) {
          leadingStripped += 1;
          if (segment.tags.includes("#EXT-X-DISCONTINUITY")) {
            leadingDiscontinuitiesStripped += 1;
          }
          if (segHadMap) carriedMapTag = currentMapTag;
          if (!segHadKey && carriedKeyTag === null && currentKeyTag !== null) {
            carriedKeyTag = currentKeyTag;
          }
        } else {
          strippedMiddleSegment = true;
        }
        continue;
      }
      if (strippedMiddleSegment) {
        return {
          manifest,
          usedSafeFallback: true,
          fallbackReason: "middle-segment-sequence-shift-prevented",
          stats: {
            totalSegments: primary.segments.length,
            adSegmentsBefore: primary.adSegments,
            liveSegmentsBefore,
            swappedCount: 0,
            strippedCount: 0,
            remainingSegments: primary.segments.length
          }
        };
      }
      const outTags = [...segment.tags];
      if (!seenKeptLive) {
        if (leadingStripped > 0) {
          if (segment.hasUnresolvedImplicitByterange) {
            return {
              manifest,
              usedSafeFallback: true,
              fallbackReason: "unresolved-implicit-byterange",
              stats: {
                totalSegments: primary.segments.length,
                adSegmentsBefore: primary.adSegments,
                liveSegmentsBefore,
                swappedCount: 0,
                strippedCount: 0,
                remainingSegments: primary.segments.length
              }
            };
          }
          if (segment.resolvedByteRangeTag) {
            const brIdx = outTags.findIndex((t) => t.startsWith("#EXT-X-BYTERANGE:"));
            if (brIdx !== -1) {
              outTags[brIdx] = segment.resolvedByteRangeTag;
            }
          }
        }
        if (carriedMapTag && !outTags.some((t) => t.startsWith("#EXT-X-MAP:"))) {
          outTags.unshift(carriedMapTag);
        }
        if (carriedKeyTag && !outTags.some((t) => t.startsWith("#EXT-X-KEY:"))) {
          outTags.unshift(carriedKeyTag);
        } else if (carriedKeyReset && !outTags.some((t) => t.startsWith("#EXT-X-KEY:"))) {
          outTags.unshift("#EXT-X-KEY:METHOD=NONE");
        }
        carriedMapTag = null;
        carriedKeyTag = null;
        carriedKeyReset = false;
      }
      seenKeptLive = true;
      outputSegments.push({ ...segment, tags: outTags });
    }
    if (outputSegments.length === 0) {
      return {
        manifest,
        usedSafeFallback: true,
        fallbackReason: "empty-strict-playlist-prevented",
        stats: {
          totalSegments: primary.segments.length,
          adSegmentsBefore: primary.adSegments,
          liveSegmentsBefore,
          swappedCount: 0,
          strippedCount: 0,
          remainingSegments: primary.segments.length
        }
      };
    }
    const currentOutputFirstSeq = primary.mediaSequence + leadingStripped;
    const finalHeaders = primary.headers.filter((line) => {
      if (line.startsWith("#EXT-X-TWITCH-PREFETCH:") && lineContainsAdTag(line)) {
        return false;
      }
      return !lineContainsAdTag(line);
    }).map((line) => {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        return `#EXT-X-MEDIA-SEQUENCE:${currentOutputFirstSeq}`;
      }
      if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
        return `#EXT-X-DISCONTINUITY-SEQUENCE:${primary.discontinuitySequence + leadingDiscontinuitiesStripped}`;
      }
      return line;
    });
    if (leadingDiscontinuitiesStripped > 0 && !primary.hasExplicitDiscontinuitySequence) {
      const seqIdx = finalHeaders.findIndex((l) => l.startsWith("#EXT-X-MEDIA-SEQUENCE:"));
      const discLine = `#EXT-X-DISCONTINUITY-SEQUENCE:${primary.discontinuitySequence + leadingDiscontinuitiesStripped}`;
      if (seqIdx !== -1) {
        finalHeaders.splice(seqIdx + 1, 0, discLine);
      } else {
        finalHeaders.push(discLine);
      }
    }
    if (leadingStripped > 0 && !primary.hasExplicitMediaSequence) {
      const targetIdx = finalHeaders.findIndex((l) => l.startsWith("#EXT-X-TARGETDURATION:"));
      const seqLine = `#EXT-X-MEDIA-SEQUENCE:${currentOutputFirstSeq}`;
      if (targetIdx !== -1) {
        finalHeaders.splice(targetIdx + 1, 0, seqLine);
      } else {
        finalHeaders.push(seqLine);
      }
    }
    const lines = [...finalHeaders];
    for (const seg of outputSegments) {
      lines.push(...seg.tags, seg.uri);
    }
    lines.push(...primary.trailingTags, ...primary.footers);
    const candidateManifest = `${lines.join("\n")}
`;
    if (!validateMediaPlaylist(candidateManifest).valid) {
      return {
        manifest,
        usedSafeFallback: true,
        fallbackReason: "invalid-modified-playlist-prevented",
        stats: {
          totalSegments: primary.segments.length,
          adSegmentsBefore: primary.adSegments,
          liveSegmentsBefore,
          swappedCount: 0,
          strippedCount: 0,
          remainingSegments: primary.segments.length
        }
      };
    }
    return {
      manifest: candidateManifest,
      usedSafeFallback: false,
      fallbackReason: null,
      stats: {
        totalSegments: primary.segments.length,
        adSegmentsBefore: primary.adSegments,
        liveSegmentsBefore,
        swappedCount: 0,
        strippedCount,
        remainingSegments: outputSegments.length
      }
    };
  }
  var TS_PACKET_SIZE = 188;
  var TS_SYNC_BYTE = 71;
  var MPEG_PTS_CLOCK_HZ = 9e4;
  var MPEG_TS_WRAP_SECONDS = 2 ** 33 / MPEG_PTS_CLOCK_HZ;
  function readUint32BE(bytes, offset) {
    return (bytes[offset] << 24 | bytes[offset + 1] << 16 | bytes[offset + 2] << 8 | bytes[offset + 3]) >>> 0;
  }
  function readInt32BE(bytes, offset) {
    return bytes[offset] << 24 | bytes[offset + 1] << 16 | bytes[offset + 2] << 8 | bytes[offset + 3];
  }
  function readAscii4(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
  }
  function decodePesTimestamp(bytes, offset, expectedTopNibble = null) {
    const b0 = bytes[offset];
    const topNibble = b0 >> 4 & 15;
    if (expectedTopNibble !== null) {
      if (topNibble !== expectedTopNibble) return null;
    } else if (topNibble !== 2 && topNibble !== 3 && topNibble !== 1) {
      return null;
    }
    if ((b0 & 1) !== 1 || (bytes[offset + 2] & 1) !== 1 || (bytes[offset + 4] & 1) !== 1) {
      return null;
    }
    const value = (b0 & 14) * 536870912 + bytes[offset + 1] * 4194304 + (bytes[offset + 2] & 254) * 16384 + bytes[offset + 3] * 128 + ((bytes[offset + 4] & 254) >> 1);
    if (!Number.isFinite(value) || value < 0) return null;
    return value / MPEG_PTS_CLOCK_HZ;
  }
  function computeMpegTsTimestampDeltaSeconds(aSec, bSec) {
    if (!Number.isFinite(aSec) || !Number.isFinite(bSec) || aSec < 0 || bSec < 0) {
      return { deltaSeconds: NaN, wrapped: false };
    }
    const raw = Math.abs(aSec - bSec) % MPEG_TS_WRAP_SECONDS;
    const wrappedDelta = MPEG_TS_WRAP_SECONDS - raw;
    if (wrappedDelta < raw) {
      return { deltaSeconds: wrappedDelta, wrapped: true };
    }
    return { deltaSeconds: raw, wrapped: false };
  }
  function extractMp4TrackInfo(initBytes) {
    const bytes = initBytes instanceof Uint8Array ? initBytes : initBytes instanceof ArrayBuffer ? new Uint8Array(initBytes) : null;
    if (!bytes || bytes.length < 24) {
      return { tracks: [], videoTimescale: null, audioTimescale: null, firstTimescale: null };
    }
    const tracks = [];
    const parseTrak = (start, end) => {
      let trackId = null;
      let handlerType = null;
      let timescale = null;
      const walkTrak = (s, e) => {
        let off = s;
        while (off + 8 <= e) {
          let size = readUint32BE(bytes, off);
          const type = readAscii4(bytes, off + 4);
          let headerSize = 8;
          if (size === 1) {
            if (off + 16 > e) break;
            size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
            headerSize = 16;
          } else if (size === 0) {
            size = e - off;
          }
          if (size < headerSize || off + size > e) break;
          const body = off + headerSize;
          const boxEnd = off + size;
          if (type === "tkhd" && body + 20 <= boxEnd) {
            const version = bytes[body];
            const idOff = version === 1 ? body + 20 : body + 12;
            if (idOff + 4 <= boxEnd) trackId = readUint32BE(bytes, idOff);
          } else if (type === "mdia") {
            walkTrak(body, boxEnd);
          } else if (type === "hdlr" && body + 12 <= boxEnd) {
            handlerType = readAscii4(bytes, body + 8);
          } else if (type === "mdhd" && body + 16 <= boxEnd) {
            const version = bytes[body];
            const tsOff = version === 1 ? body + 20 : body + 12;
            if (tsOff + 4 <= boxEnd) {
              const val = readUint32BE(bytes, tsOff);
              if (val > 0) timescale = val;
            }
          }
          off = boxEnd;
        }
      };
      walkTrak(start, end);
      if (timescale !== null) {
        tracks.push({ trackId, handlerType, timescale });
      }
    };
    const walkMoov = (start, end) => {
      let off = start;
      while (off + 8 <= end) {
        let size = readUint32BE(bytes, off);
        const type = readAscii4(bytes, off + 4);
        let headerSize = 8;
        if (size === 1) {
          if (off + 16 > end) break;
          size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
          headerSize = 16;
        } else if (size === 0) {
          size = end - off;
        }
        if (size < headerSize || off + size > end) break;
        const body = off + headerSize;
        const boxEnd = off + size;
        if (type === "moov") walkMoov(body, boxEnd);
        else if (type === "trak") parseTrak(body, boxEnd);
        off = boxEnd;
      }
    };
    walkMoov(0, bytes.length);
    const videoTrack = tracks.find((t) => t.handlerType === "vide") || null;
    const audioTrack = tracks.find((t) => t.handlerType === "soun") || null;
    return {
      tracks,
      videoTimescale: videoTrack?.timescale ?? null,
      audioTimescale: audioTrack?.timescale ?? null,
      firstTimescale: tracks[0]?.timescale ?? null
    };
  }
  function extractMediaTimestamps(inputBytes, containerExt = "ts", { trackInfo = null, timescale = null } = {}) {
    const bytes = inputBytes instanceof Uint8Array ? inputBytes : inputBytes instanceof ArrayBuffer ? new Uint8Array(inputBytes) : null;
    const empty = {
      container: String(containerExt || "").toLowerCase().replace(/^\./, "") || null,
      videoPtsSeconds: null,
      videoDtsSeconds: null,
      audioPtsSeconds: null,
      firstPtsSeconds: null,
      decodeTimeSeconds: null,
      compositionOffsetSeconds: null
    };
    if (!bytes || bytes.length < 16) return empty;
    const ext = empty.container || (bytes[0] === TS_SYNC_BYTE ? "ts" : "");
    if (ext === "ts") {
      let startOffset = -1;
      const scanLimit = Math.min(bytes.length - TS_PACKET_SIZE, TS_PACKET_SIZE * 2);
      for (let i = 0; i <= scanLimit; i += 1) {
        if (bytes[i] !== TS_SYNC_BYTE) continue;
        if (i + TS_PACKET_SIZE < bytes.length && bytes[i + TS_PACKET_SIZE] !== TS_SYNC_BYTE) continue;
        startOffset = i;
        break;
      }
      if (startOffset < 0) return empty;
      let videoPts = null;
      let videoDts = null;
      let audioPts = null;
      let firstPts = null;
      for (let off = startOffset; off + TS_PACKET_SIZE <= bytes.length; off += TS_PACKET_SIZE) {
        if (bytes[off] !== TS_SYNC_BYTE) break;
        const pusi = (bytes[off + 1] & 64) !== 0;
        if (!pusi) continue;
        const afc = bytes[off + 3] >> 4 & 3;
        if (afc === 0 || afc === 2) continue;
        let pos = off + 4;
        if (afc === 3) pos += 1 + bytes[pos];
        if (pos + 14 > off + TS_PACKET_SIZE) continue;
        if (bytes[pos] !== 0 || bytes[pos + 1] !== 0 || bytes[pos + 2] !== 1) continue;
        const streamId = bytes[pos + 3];
        const isVideo = streamId >= 224 && streamId <= 239;
        const isAudio = streamId >= 192 && streamId <= 223;
        if (!isVideo && !isAudio) continue;
        const ptsDtsFlags = bytes[pos + 7] >> 6 & 3;
        if (ptsDtsFlags !== 2 && ptsDtsFlags !== 3) continue;
        const p = pos + 9;
        if (p + 5 > off + TS_PACKET_SIZE) continue;
        const pts = decodePesTimestamp(bytes, p, ptsDtsFlags);
        if (pts === null) continue;
        let dts = pts;
        if (ptsDtsFlags === 3 && p + 10 <= off + TS_PACKET_SIZE) {
          const parsedDts = decodePesTimestamp(bytes, p + 5, 1);
          if (parsedDts !== null) dts = parsedDts;
        }
        if (firstPts === null) firstPts = pts;
        if (isVideo && videoPts === null) {
          videoPts = pts;
          videoDts = dts;
        } else if (isAudio && audioPts === null) {
          audioPts = pts;
        }
        if (videoPts !== null && audioPts !== null) break;
      }
      return {
        container: "ts",
        videoPtsSeconds: videoPts,
        videoDtsSeconds: videoDts,
        audioPtsSeconds: audioPts,
        firstPtsSeconds: firstPts,
        decodeTimeSeconds: videoDts,
        compositionOffsetSeconds: videoPts !== null && videoDts !== null ? videoPts - videoDts : null
      };
    }
    if (ext === "m4s" || ext === "mp4" || ext === "fmp4") {
      const explicitTs = Number(timescale);
      const hasTrackInfo = Array.isArray(trackInfo?.tracks) && trackInfo.tracks.length > 0;
      if (!hasTrackInfo && (!Number.isFinite(explicitTs) || explicitTs <= 0)) {
        return empty;
      }
      let videoPts = null;
      let videoDts = null;
      let audioPts = null;
      let firstPts = null;
      let firstDecode = null;
      let firstCto = null;
      const parseTraf = (start, end) => {
        let trackId = null;
        let decodeTime = null;
        let cto = null;
        let off = start;
        while (off + 8 <= end) {
          let size = readUint32BE(bytes, off);
          const type = readAscii4(bytes, off + 4);
          let headerSize = 8;
          if (size === 1) {
            if (off + 16 > end) break;
            size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
            headerSize = 16;
          } else if (size === 0) {
            size = end - off;
          }
          if (size < headerSize || off + size > end) break;
          const body = off + headerSize;
          const boxEnd = off + size;
          if (type === "tfhd" && body + 8 <= boxEnd) {
            trackId = readUint32BE(bytes, body + 4);
          } else if (type === "tfdt" && body + 8 <= boxEnd) {
            const version = bytes[body];
            if (version === 0) decodeTime = readUint32BE(bytes, body + 4);
            else if (version === 1 && body + 12 <= boxEnd) {
              decodeTime = readUint32BE(bytes, body + 4) * 4294967296 + readUint32BE(bytes, body + 8);
            }
          } else if (type === "trun" && body + 12 <= boxEnd) {
            const version = bytes[body];
            const flags = (bytes[body + 1] << 16 | bytes[body + 2] << 8 | bytes[body + 3]) >>> 0;
            const sampleCount = readUint32BE(bytes, body + 4);
            if (sampleCount > 0 && (flags & 2048) !== 0) {
              let cursor = body + 8;
              if ((flags & 1) !== 0) cursor += 4;
              if ((flags & 4) !== 0) cursor += 4;
              if ((flags & 256) !== 0) cursor += 4;
              if ((flags & 512) !== 0) cursor += 4;
              if ((flags & 1024) !== 0) cursor += 4;
              if (cursor + 4 <= boxEnd) {
                cto = version === 1 ? readInt32BE(bytes, cursor) : readUint32BE(bytes, cursor);
              }
            }
          }
          off = boxEnd;
        }
        if (decodeTime === null || !Number.isFinite(decodeTime) || decodeTime < 0) return;
        const matchedTrack = hasTrackInfo ? trackInfo.tracks.find((t) => trackId !== null && t.trackId === trackId) || null : null;
        const ts = matchedTrack?.timescale ?? (Number.isFinite(explicitTs) && explicitTs > 0 ? explicitTs : null);
        if (!ts || ts <= 0) return;
        const dtsSec = decodeTime / ts;
        const ctoSec = cto !== null ? cto / ts : 0;
        const ptsSec = dtsSec + ctoSec;
        if (firstPts === null) {
          firstPts = ptsSec;
          firstDecode = dtsSec;
          firstCto = cto !== null ? ctoSec : null;
        }
        if (matchedTrack?.handlerType === "vide" && videoPts === null) {
          videoPts = ptsSec;
          videoDts = dtsSec;
        } else if (matchedTrack?.handlerType === "soun" && audioPts === null) {
          audioPts = ptsSec;
        } else if (!matchedTrack && videoPts === null) {
          videoPts = ptsSec;
          videoDts = dtsSec;
        }
      };
      const walk = (start, end) => {
        let off = start;
        while (off + 8 <= end) {
          let size = readUint32BE(bytes, off);
          const type = readAscii4(bytes, off + 4);
          let headerSize = 8;
          if (size === 1) {
            if (off + 16 > end) break;
            size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
            headerSize = 16;
          } else if (size === 0) {
            size = end - off;
          }
          if (size < headerSize || off + size > end) break;
          const body = off + headerSize;
          const boxEnd = off + size;
          if (type === "moof") walk(body, boxEnd);
          else if (type === "traf") parseTraf(body, boxEnd);
          off = boxEnd;
        }
      };
      walk(0, bytes.length);
      return {
        container: ext,
        videoPtsSeconds: videoPts,
        videoDtsSeconds: videoDts,
        audioPtsSeconds: audioPts,
        firstPtsSeconds: firstPts,
        decodeTimeSeconds: firstDecode,
        compositionOffsetSeconds: firstCto
      };
    }
    return empty;
  }

  // src/core/mediaStateMachine.js
  var GLOBAL_STATES = Object.freeze([
    "initializing",
    "ready",
    "degraded",
    "destroying",
    "destroyed",
    "failed"
  ]);
  var CHANNEL_STATES = Object.freeze([
    "idle",
    "active",
    "switching",
    "invalidated"
  ]);
  var MEDIA_STATES = Object.freeze([
    "initializing",
    "source-mapped",
    "live",
    "ad-detected",
    "acquiring",
    "clean-verified",
    "clean-handoff",
    "recovery",
    "safe-fallback",
    "channel-switch",
    "invalidated",
    "teardown"
  ]);
  var PLAYER_STATES = Object.freeze([
    "discovered",
    "attached",
    "playing",
    "paused-by-user",
    "paused-auto",
    "buffering",
    "stalled",
    "recovering",
    "removed"
  ]);
  var WORKER_STATES = Object.freeze([
    "created",
    "ready",
    "active",
    "degraded",
    "invalidated",
    "terminated"
  ]);
  var GLOBAL_TRANSITIONS = Object.freeze({
    initializing: /* @__PURE__ */ new Set(["ready", "degraded", "failed", "destroying"]),
    ready: /* @__PURE__ */ new Set(["degraded", "destroying", "failed"]),
    degraded: /* @__PURE__ */ new Set(["ready", "destroying", "failed"]),
    failed: /* @__PURE__ */ new Set(["destroying", "initializing"]),
    destroying: /* @__PURE__ */ new Set(["destroyed"]),
    destroyed: /* @__PURE__ */ new Set(["initializing"])
  });
  var CHANNEL_TRANSITIONS = Object.freeze({
    idle: /* @__PURE__ */ new Set(["active", "switching", "invalidated"]),
    active: /* @__PURE__ */ new Set(["switching", "invalidated", "idle"]),
    switching: /* @__PURE__ */ new Set(["active", "invalidated", "idle"]),
    invalidated: /* @__PURE__ */ new Set(["idle", "active"])
  });
  var MEDIA_TRANSITIONS = Object.freeze({
    initializing: /* @__PURE__ */ new Set(["source-mapped", "live", "ad-detected", "safe-fallback", "channel-switch", "invalidated", "teardown"]),
    "source-mapped": /* @__PURE__ */ new Set(["live", "ad-detected", "acquiring", "clean-verified", "safe-fallback", "channel-switch", "invalidated", "teardown"]),
    live: /* @__PURE__ */ new Set(["ad-detected", "acquiring", "recovery", "safe-fallback", "channel-switch", "invalidated", "teardown", "source-mapped"]),
    "ad-detected": /* @__PURE__ */ new Set(["acquiring", "clean-verified", "clean-handoff", "live", "recovery", "safe-fallback", "channel-switch", "invalidated", "teardown"]),
    acquiring: /* @__PURE__ */ new Set(["clean-verified", "safe-fallback", "ad-detected", "live", "channel-switch", "invalidated", "teardown"]),
    "clean-verified": /* @__PURE__ */ new Set(["clean-handoff", "live", "ad-detected", "safe-fallback", "channel-switch", "invalidated", "teardown"]),
    "clean-handoff": /* @__PURE__ */ new Set(["live", "recovery", "ad-detected", "safe-fallback", "channel-switch", "invalidated", "teardown"]),
    recovery: /* @__PURE__ */ new Set(["live", "ad-detected", "safe-fallback", "channel-switch", "invalidated", "teardown"]),
    "safe-fallback": /* @__PURE__ */ new Set(["live", "ad-detected", "acquiring", "recovery", "channel-switch", "invalidated", "teardown"]),
    "channel-switch": /* @__PURE__ */ new Set(["initializing", "source-mapped", "invalidated", "teardown"]),
    invalidated: /* @__PURE__ */ new Set(["teardown"]),
    teardown: /* @__PURE__ */ new Set([])
  });
  var PLAYER_TRANSITIONS = Object.freeze({
    discovered: /* @__PURE__ */ new Set(["attached", "playing", "paused-by-user", "paused-auto", "buffering", "removed"]),
    attached: /* @__PURE__ */ new Set(["playing", "paused-by-user", "paused-auto", "buffering", "stalled", "recovering", "removed"]),
    playing: /* @__PURE__ */ new Set(["paused-by-user", "paused-auto", "buffering", "stalled", "recovering", "attached", "removed"]),
    "paused-by-user": /* @__PURE__ */ new Set(["playing", "buffering", "attached", "removed"]),
    "paused-auto": /* @__PURE__ */ new Set(["playing", "paused-by-user", "buffering", "stalled", "recovering", "attached", "removed"]),
    buffering: /* @__PURE__ */ new Set(["playing", "paused-by-user", "paused-auto", "stalled", "recovering", "attached", "removed"]),
    stalled: /* @__PURE__ */ new Set(["recovering", "playing", "buffering", "paused-by-user", "paused-auto", "removed"]),
    recovering: /* @__PURE__ */ new Set(["playing", "buffering", "stalled", "paused-by-user", "paused-auto", "removed"]),
    removed: /* @__PURE__ */ new Set([])
  });
  var WORKER_TRANSITIONS = Object.freeze({
    created: /* @__PURE__ */ new Set(["ready", "active", "degraded", "invalidated", "terminated"]),
    ready: /* @__PURE__ */ new Set(["active", "degraded", "invalidated", "terminated"]),
    active: /* @__PURE__ */ new Set(["degraded", "invalidated", "terminated"]),
    degraded: /* @__PURE__ */ new Set(["active", "invalidated", "terminated"]),
    invalidated: /* @__PURE__ */ new Set(["terminated"]),
    terminated: /* @__PURE__ */ new Set([])
  });
  var DOMAIN_TABLES = Object.freeze({
    global: GLOBAL_TRANSITIONS,
    channel: CHANNEL_TRANSITIONS,
    media: MEDIA_TRANSITIONS,
    player: PLAYER_TRANSITIONS,
    worker: WORKER_TRANSITIONS
  });
  function canTransition(domain, fromState, toState) {
    const table = DOMAIN_TABLES[domain];
    if (!table) return false;
    if (fromState === toState) return true;
    const allowed = table[fromState];
    return Boolean(allowed && allowed.has(toState));
  }
  var StateMachine = class {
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
          reason: reason || "invalid-transition",
          ts: Date.now()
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
        recent: this.#history.slice(-5)
      };
    }
  };

  // src/core/mediaContext.js
  var DEFAULT_MAX_CONTEXTS = 64;
  var DEFAULT_MAX_TOMBSTONES = 256;
  var DEFAULT_MAX_SOURCE_LINKS = 128;
  function sanitizeSourceKey(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
    try {
      const parsed = new URL(rawUrl);
      const path = parsed.pathname.replace(/\/v1\/playlist\/[^/]+\.m3u8$/i, "/v1/playlist/[playlist].m3u8");
      return `${parsed.host.toLowerCase()}${path}`;
    } catch {
      return null;
    }
  }
  var MediaContextManager = class {
    #nextId = 1;
    #maxContexts;
    #maxTombstones;
    #maxSourceLinks;
    #contexts = /* @__PURE__ */ new Map();
    #tombstones = /* @__PURE__ */ new Set();
    #tombstoneOrder = [];
    #rejectedCapacity = 0;
    #resurrectionBlocked = 0;
    #invalidatedTotal = 0;
    constructor({
      maxContexts = DEFAULT_MAX_CONTEXTS,
      maxTombstones = DEFAULT_MAX_TOMBSTONES,
      maxSourceLinks = DEFAULT_MAX_SOURCE_LINKS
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
      playerId = null
    } = {}) {
      if (this.#contexts.size >= this.#maxContexts) {
        this.#rejectedCapacity += 1;
        return null;
      }
      const now = Date.now();
      const id = `ctx_${this.#nextId++}`;
      const normalizedChannel = typeof channel === "string" && channel.trim() ? channel.trim().toLowerCase() : null;
      const context = {
        id,
        channel: normalizedChannel,
        channelEpoch: Number.isFinite(channelEpoch) ? channelEpoch : 0,
        sourceIdentity: sanitizeSourceKey(sourceUrl || masterUrl),
        masterIdentity: sanitizeSourceKey(masterUrl),
        mediaIdentities: /* @__PURE__ */ new Set(),
        stateMachine: new StateMachine("media", "initializing"),
        acquisitionGeneration: 0,
        playbackGeneration: 0,
        liveTimelineEstablished: false,
        valid: true,
        invalidatedReason: null,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        workerIds: /* @__PURE__ */ new Set(),
        playerIds: /* @__PURE__ */ new Set(),
        adState: {
          isAdActive: false,
          primaryAdActive: false,
          activeStage: "idle",
          adBreakStartTs: 0,
          adHoldUntilTs: 0,
          lastAdSeenTs: 0
        }
      };
      if (workerId) context.workerIds.add(workerId);
      if (playerId) context.playerIds.add(playerId);
      this.#contexts.set(id, context);
      return context;
    }
    getContext(id) {
      if (!id || typeof id !== "string") return null;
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
        ctx.stateMachine.transition("source-mapped", "media-linked");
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
      const normalized = typeof channel === "string" && channel.trim() ? channel.trim().toLowerCase() : null;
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
      if (!ctx || !patch || typeof patch !== "object") return false;
      if (typeof patch.isAdActive === "boolean") ctx.adState.isAdActive = patch.isAdActive;
      if (typeof patch.primaryAdActive === "boolean") ctx.adState.primaryAdActive = patch.primaryAdActive;
      if (typeof patch.activeStage === "string") ctx.adState.activeStage = patch.activeStage;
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
    invalidateContext(id, reason = "invalidated") {
      const ctx = this.#contexts.get(id);
      if (!ctx) return false;
      ctx.valid = false;
      ctx.invalidatedReason = reason;
      ctx.stateMachine.transition("invalidated", reason);
      ctx.stateMachine.transition("teardown", reason);
      ctx.workerIds.clear();
      ctx.playerIds.clear();
      ctx.mediaIdentities.clear();
      this.#contexts.delete(id);
      this.#recordTombstone(id);
      this.#invalidatedTotal += 1;
      return true;
    }
    invalidateByChannel(channel, { exceptEpoch = null, reason = "channel-change" } = {}) {
      const normalized = typeof channel === "string" && channel.trim() ? channel.trim().toLowerCase() : null;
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
    clear(reason = "runtime-teardown") {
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
            activeStage = ctx.adState.activeStage || "stage-2-clean-master";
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
        invalidatedTotal: this.#invalidatedTotal
      };
    }
  };

  // src/core/playerRegistry.js
  var DEFAULT_MAX_PLAYERS = 32;
  var PBP_CONTAINER_SELECTOR = '[data-a-target*="pbp"], [data-test-selector*="pbp"], [data-a-target*="picture-by-picture"], [data-test-selector*="picture-by-picture"], .picture-by-picture-player';
  var PLAYER_AND_PBP_CONTAINER_SELECTOR = `[data-a-target="video-player"], .video-player, ${PBP_CONTAINER_SELECTOR}`;
  function findPlayerContainer(videoEl) {
    try {
      return videoEl?.closest?.(PLAYER_AND_PBP_CONTAINER_SELECTOR) || null;
    } catch {
      return null;
    }
  }
  function safeClassList(el2) {
    try {
      return typeof el2?.className === "string" ? el2.className.toLowerCase() : "";
    } catch {
      return "";
    }
  }
  function safeAttr(el2, name) {
    try {
      return el2?.getAttribute?.(name) || "";
    } catch {
      return "";
    }
  }
  function classifyPlayer(videoEl, doc) {
    if (!videoEl) return "unknown";
    try {
      if (doc?.pictureInPictureElement && doc.pictureInPictureElement === videoEl) {
        return "pip";
      }
    } catch {
    }
    const testSelector = safeAttr(videoEl, "data-test-selector").toLowerCase();
    const className = safeClassList(videoEl);
    if (testSelector.includes("ad-video") || className.includes("ad-video")) {
      return "ad";
    }
    if (testSelector.includes("preview") || className.includes("preview-player")) {
      return "preview";
    }
    try {
      const pbpContainer = videoEl.closest?.(PBP_CONTAINER_SELECTOR);
      if (pbpContainer) {
        if (typeof pbpContainer.matches === "function") {
          if (pbpContainer.matches(PBP_CONTAINER_SELECTOR)) return "pbp-side";
        } else {
          const containerAttrs = `${safeAttr(pbpContainer, "data-a-target")} ${safeAttr(pbpContainer, "data-test-selector")} ${safeClassList(pbpContainer)}`.toLowerCase();
          if (containerAttrs.includes("pbp") || containerAttrs.includes("picture-by-picture")) {
            return "pbp-side";
          }
        }
      }
    } catch {
    }
    if (testSelector.includes("video-player") || safeAttr(videoEl, "data-a-target") === "video-player") {
      return "main";
    }
    return "unknown";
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
  var PlayerRegistry = class {
    #nextId = 1;
    #maxPlayers;
    #entries = /* @__PURE__ */ new Map();
    #byElement = /* @__PURE__ */ new WeakMap();
    #doc = null;
    #observer = null;
    #rejectedCapacity = 0;
    #removedTotal = 0;
    #logger;
    #onPlayersChanged;
    #lastPlayersSignature = "";
    #notifyingChange = false;
    constructor({ maxPlayers = DEFAULT_MAX_PLAYERS, logger = null, onPlayersChanged = null } = {}) {
      this.#maxPlayers = Math.max(1, maxPlayers);
      this.#logger = logger;
      this.#onPlayersChanged = typeof onPlayersChanged === "function" ? onPlayersChanged : null;
    }
    attach(doc, lifecycleScope = null) {
      if (!doc || typeof doc.querySelectorAll !== "function") return;
      this.#doc = doc;
      this.scan();
      if (typeof MutationObserver === "function" && doc.documentElement) {
        const observer = new MutationObserver(() => {
          this.scan();
        });
        this.#observer = observer;
        if (lifecycleScope?.observe) {
          lifecycleScope.observe(observer, doc.documentElement, {
            childList: true,
            subtree: true
          });
        } else {
          observer.observe(doc.documentElement, {
            childList: true,
            subtree: true
          });
        }
      }
    }
    register(videoEl) {
      if (!videoEl || typeof videoEl !== "object") return null;
      const existingId = this.#byElement.get(videoEl);
      if (existingId && this.#entries.has(existingId)) {
        const entry2 = this.#entries.get(existingId);
        const refreshedContainer = findPlayerContainer(videoEl);
        if (refreshedContainer) entry2.containerElement = refreshedContainer;
        entry2.classification = classifyPlayer(videoEl, this.#doc);
        entry2.lastSeenAt = Date.now();
        return entry2;
      }
      if (this.#entries.size >= this.#maxPlayers) {
        this.#rejectedCapacity += 1;
        return null;
      }
      const id = `player_${this.#nextId++}`;
      const now = Date.now();
      const containerElement = findPlayerContainer(videoEl);
      const entry = {
        id,
        element: videoEl,
        containerElement,
        classification: classifyPlayer(videoEl, this.#doc),
        contextId: null,
        stateMachine: new StateMachine("player", "discovered"),
        userPaused: false,
        lastCurrentTime: Number(videoEl.currentTime || 0),
        lastDecodedFrames: readDecodedFrames(videoEl),
        lastBufferedAhead: readBufferedAhead(videoEl),
        bufferingStartedAt: null,
        bufferingStartedCurrentTime: null,
        playbackResumedAt: null,
        totalBufferingMs: 0,
        lastBufferingDurationMs: 0,
        totalCancelledBufferingMs: 0,
        lastCancelledBufferingDurationMs: 0,
        bufferingEvents: 0,
        cancelledBufferingEvents: 0,
        lastBufferingOutcome: null,
        bufferListeners: null,
        createdAt: now,
        lastSeenAt: now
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
        this.#logger?.debug?.("PlayerRegistry", "Video buffering started", {
          playerId: entry.id,
          playerClass: entry.classification,
          contextId: entry.contextId,
          event: event?.type || "unknown",
          currentTime: Number(videoEl.currentTime || 0),
          bufferedAheadSeconds: readBufferedAhead(videoEl)
        });
      };
      const onPlayback = (event) => {
        if (entry.bufferingStartedAt === null) return;
        if (event?.type === "playing") {
          entry.playbackResumedAt = Date.now();
          return;
        }
        if (event?.type !== "timeupdate" || videoEl.paused || videoEl.seeking || Number(videoEl.currentTime || 0) <= entry.bufferingStartedCurrentTime + 0.05) return;
        const durationMs = Math.max(0, Date.now() - entry.bufferingStartedAt);
        const playingToProgressMs = entry.playbackResumedAt === null ? null : Math.max(0, Date.now() - entry.playbackResumedAt);
        entry.totalBufferingMs += durationMs;
        entry.lastBufferingDurationMs = durationMs;
        entry.lastBufferingOutcome = "playback-progress-observed";
        entry.bufferingStartedAt = null;
        entry.bufferingStartedCurrentTime = null;
        entry.playbackResumedAt = null;
        this.#logger?.debug?.("PlayerRegistry", "Video buffering ended", {
          playerId: entry.id,
          playerClass: entry.classification,
          contextId: entry.contextId,
          event: event?.type || "unknown",
          outcome: "playback-progress-observed",
          durationMs,
          playingToProgressMs,
          totalBufferingMs: entry.totalBufferingMs,
          currentTime: Number(videoEl.currentTime || 0),
          bufferedAheadSeconds: readBufferedAhead(videoEl)
        });
      };
      const onInterrupted = (event) => {
        if (entry.bufferingStartedAt === null) return;
        const durationMs = Math.max(0, Date.now() - entry.bufferingStartedAt);
        entry.cancelledBufferingEvents += 1;
        entry.totalCancelledBufferingMs += durationMs;
        entry.lastCancelledBufferingDurationMs = durationMs;
        entry.lastBufferingOutcome = event?.type === "pause" ? "paused-before-progress" : event?.type || "interrupted";
        entry.bufferingStartedAt = null;
        entry.bufferingStartedCurrentTime = null;
        entry.playbackResumedAt = null;
        this.#logger?.debug?.("PlayerRegistry", "Buffering observation ended without confirmed playback progress", {
          playerId: entry.id,
          contextId: entry.contextId,
          event: event?.type || "unknown",
          outcome: entry.lastBufferingOutcome,
          elapsedMs: durationMs,
          totalCancelledBufferingMs: entry.totalCancelledBufferingMs
        });
      };
      const onSeeked = () => {
        if (entry.bufferingStartedAt !== null || entry.lastBufferingOutcome !== "seeking") return;
        if (videoEl.paused || videoEl.seeking || videoEl.ended || Number(videoEl.readyState || 0) >= 3) return;
        onBuffering({ type: "post-seek-unready" });
      };
      const listeners = [
        ["waiting", onBuffering],
        ["stalled", onBuffering],
        ["playing", onPlayback],
        ["timeupdate", onPlayback],
        ["pause", onInterrupted],
        ["seeking", onInterrupted],
        ["seeked", onSeeked],
        ["ended", onInterrupted]
      ];
      for (const [type, listener] of listeners) videoEl.addEventListener?.(type, listener);
      entry.bufferListeners = listeners;
    }
    scan() {
      if (!this.#doc || typeof this.#doc.querySelectorAll !== "function") return 0;
      let videos = [];
      try {
        videos = [...this.#doc.querySelectorAll("video")];
      } catch {
        return 0;
      }
      const seenIds = /* @__PURE__ */ new Set();
      for (const videoEl of videos) {
        const container = findPlayerContainer(videoEl);
        const staleEntry = container ? [...this.#entries.values()].find((entry2) => entry2.element?.isConnected === false && entry2.containerElement === container) : null;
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
      if (this.#onPlayersChanged && !this.#notifyingChange) {
        const signature = [...this.#entries.values()].map((e) => `${e.id}:${e.classification}`).sort().join("|");
        if (signature !== this.#lastPlayersSignature) {
          this.#lastPlayersSignature = signature;
          this.#notifyingChange = true;
          try {
            this.#onPlayersChanged();
          } catch {
          } finally {
            this.#notifyingChange = false;
          }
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
      if (!videoEl || typeof videoEl !== "object") return null;
      const id = this.#byElement.get(videoEl);
      return id ? this.#entries.get(id) || null : null;
    }
    replaceElement(playerId, videoEl) {
      const entry = this.#entries.get(playerId);
      if (!entry || !videoEl || typeof videoEl !== "object") return false;
      if (entry.bufferingStartedAt !== null) {
        const durationMs = Math.max(0, Date.now() - entry.bufferingStartedAt);
        entry.cancelledBufferingEvents += 1;
        entry.lastBufferingOutcome = "player-element-replaced";
        entry.bufferingStartedAt = null;
        entry.bufferingStartedCurrentTime = null;
        entry.playbackResumedAt = null;
        this.#logger?.debug?.("PlayerRegistry", "Video buffering measurement ended on player element replacement", {
          playerId: entry.id,
          contextId: entry.contextId,
          durationMs,
          outcome: "player-element-replaced",
          reason: "player-element-replaced"
        });
      }
      const currentOwner = this.#byElement.get(videoEl);
      if (currentOwner && currentOwner !== playerId) return false;
      if (entry.element) {
        for (const [type, listener] of entry.bufferListeners || []) entry.element.removeEventListener?.(type, listener);
        this.#byElement.delete(entry.element);
      }
      entry.element = videoEl;
      entry.containerElement = findPlayerContainer(videoEl) || entry.containerElement;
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
        entry.stateMachine.transition("attached", "context-bound");
      }
      return true;
    }
    snapshotPlayback(playerId) {
      const entry = this.#entries.get(playerId);
      if (!entry || !entry.element) return null;
      const el2 = entry.element;
      const currentTime = Number(el2.currentTime || 0);
      const decodedFrames = readDecodedFrames(el2);
      const bufferedAhead = readBufferedAhead(el2);
      const progressed = currentTime > entry.lastCurrentTime + 0.05;
      const frameProgressed = decodedFrames !== null && entry.lastDecodedFrames !== null && decodedFrames > entry.lastDecodedFrames;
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
        readyState: Number(el2.readyState || 0),
        paused: Boolean(el2.paused),
        seeking: Boolean(el2.seeking),
        bufferedAhead,
        decodedFrames,
        progressed,
        frameProgressed,
        userPaused: entry.userPaused
      };
    }
    markUserPaused(playerId, isPaused) {
      const entry = this.#entries.get(playerId);
      if (!entry) return false;
      entry.userPaused = Boolean(isPaused);
      if (entry.userPaused) {
        entry.stateMachine.transition("paused-by-user", "user-pause");
      }
      return true;
    }
    remove(playerId) {
      const entry = this.#entries.get(playerId);
      if (!entry) return false;
      for (const [type, listener] of entry.bufferListeners || []) entry.element?.removeEventListener?.(type, listener);
      entry.stateMachine.transition("removed", "player-removed");
      this.#entries.delete(playerId);
      this.#removedTotal += 1;
      return true;
    }
    clear() {
      if (this.#observer) {
        try {
          this.#observer.disconnect();
        } catch {
        }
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
      const areas = /* @__PURE__ */ new Map();
      for (const entry of playerEntries) {
        entry.classification = classifyPlayer(entry.element, this.#doc);
        try {
          const rect = entry.containerElement?.getBoundingClientRect?.() || entry.element?.getBoundingClientRect?.();
          areas.set(entry.id, rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0);
        } catch {
          areas.set(entry.id, 0);
        }
      }
      const visibleAreas = [...areas.values()].filter((area) => area > 0).sort((a, b) => b - a);
      const mainContainerMatches = playerEntries.filter((entry) => {
        if (entry.classification !== "unknown") return false;
        try {
          return Boolean(entry.element?.closest?.('[data-a-target="video-player"], .video-player, [data-test-selector="video-player"]'));
        } catch {
          return false;
        }
      });
      const soleMainContainerId = mainContainerMatches.length === 1 && !playerEntries.some((entry) => entry.classification === "main") ? mainContainerMatches[0].id : null;
      for (const entry of playerEntries) {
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
          const effectiveClass = entry.id === soleMainContainerId ? "main" : entry.classification;
          const role = effectiveClass === "pbp-side" ? "side-player" : effectiveClass === "main" ? "main" : effectiveClass === "pip" ? "pip" : area > 0 && visibleAreas.length === 1 ? "only-visible-candidate" : area > 0 && area === largestArea && area >= secondArea * 3 ? "main-candidate" : area > 0 && largestArea >= area * 3 ? "side-player" : "ambiguous";
          const livePaused = Boolean(entry.element?.paused);
          const liveReadyState = Number(entry.element?.readyState || 0);
          const liveBufferedAhead = readBufferedAhead(entry.element);
          const liveSeeking = Boolean(entry.element?.seeking);
          const liveEnded = Boolean(entry.element?.ended);
          const isRealStall = entry.bufferingStartedAt !== null && !livePaused && !liveSeeking && !liveEnded;
          const lowBufferDetected = liveBufferedAhead !== null && liveBufferedAhead < 0.25 && !livePaused && !liveSeeking && !liveEnded && liveReadyState >= 2;
          const effectiveState = entry.element?.error ? "error" : liveEnded ? "ended" : liveSeeking ? "seeking" : isRealStall ? "buffering" : livePaused && entry.stateMachine.state === "playing" ? "paused" : entry.stateMachine.state;
          return {
            id: entry.id,
            classification: entry.classification,
            effectiveClassification: effectiveClass,
            role,
            muted: Boolean(entry.element?.muted),
            containerArea: area,
            contextId: entry.contextId,
            state: entry.stateMachine.state,
            effectiveState,
            connected: entry.element?.isConnected !== false,
            paused: livePaused,
            seeking: liveSeeking,
            ended: liveEnded,
            readyState: liveReadyState,
            currentTime: Number(entry.element?.currentTime || 0),
            bufferedAheadSeconds: liveBufferedAhead,
            lowBufferDetected,
            isRealStall,
            buffering: isRealStall,
            currentBufferingMs: isRealStall ? Date.now() - entry.bufferingStartedAt : 0,
            lastBufferingDurationMs: entry.lastBufferingDurationMs || 0,
            totalBufferingMs: entry.totalBufferingMs,
            lastCancelledBufferingDurationMs: entry.lastCancelledBufferingDurationMs || 0,
            totalCancelledBufferingMs: entry.totalCancelledBufferingMs || 0,
            bufferingEvents: entry.bufferingEvents,
            cancelledBufferingEvents: entry.cancelledBufferingEvents,
            lastBufferingOutcome: entry.lastBufferingOutcome
          };
        })
      };
    }
  };

  // src/core/workerRegistry.js
  var DEFAULT_MAX_WORKERS = 64;
  var DEFAULT_MAX_PENDING_PER_WORKER = 32;
  var DEFAULT_MAX_TOMBSTONES2 = 256;
  var WorkerRegistry = class {
    #nextId = 1;
    #maxWorkers;
    #maxPendingPerWorker;
    #maxTombstones;
    #workers = /* @__PURE__ */ new Map();
    #tombstones = /* @__PURE__ */ new Set();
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
      maxTombstones = DEFAULT_MAX_TOMBSTONES2,
      onEvict = null
    } = {}) {
      this.#maxWorkers = Math.max(1, maxWorkers);
      this.#maxPendingPerWorker = Math.max(1, maxPendingPerWorker);
      this.#maxTombstones = Math.max(16, maxTombstones);
      this.#onEvict = typeof onEvict === "function" ? onEvict : null;
    }
    register({
      id = null,
      contextId = null,
      channelEpoch = 0,
      strategy = "standard-wrapped"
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
          this.teardownWorker(evictId, "capacity-evict-disposable");
          try {
            this.#onEvict?.(evictId, evictedRec, "capacity-evict-disposable");
          } catch {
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
        stateMachine: new StateMachine("worker", "created"),
        pendingRequests: /* @__PURE__ */ new Map(),
        valid: true,
        createdAt: now,
        updatedAt: now
      };
      this.#workers.set(workerId, record);
      return record;
    }
    getWorker(workerId) {
      if (!workerId || typeof workerId !== "string") return null;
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
      record.stateMachine.transition("ready", "worker-ready");
      record.updatedAt = Date.now();
      return true;
    }
    markActive(workerId) {
      const record = this.getWorker(workerId);
      if (!record) return false;
      record.stateMachine.transition("active", "worker-active");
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
        startedAt: Date.now()
      };
      record.pendingRequests.set(requestId, token);
      record.stateMachine.transition("active", "request-started");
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
    abortPending(workerId, reason = "worker-invalidated") {
      const record = this.#workers.get(workerId);
      if (!record) return 0;
      let count = 0;
      for (const token of record.pendingRequests.values()) {
        try {
          if (!token.controller.signal.aborted) {
            token.controller.abort(new Error(reason));
          }
        } catch {
        }
        count += 1;
      }
      record.pendingRequests.clear();
      return count;
    }
    teardownWorker(workerId, reason = "worker-terminated") {
      const record = this.#workers.get(workerId);
      if (!record) return false;
      record.valid = false;
      this.abortPending(workerId, reason);
      record.stateMachine.transition("invalidated", reason);
      record.stateMachine.transition("terminated", reason);
      this.#workers.delete(workerId);
      this.#recordTombstone(workerId);
      this.#terminatedTotal += 1;
      return true;
    }
    clear(reason = "runtime-teardown") {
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
        idleEvicted: this.#idleEvicted
      };
    }
  };

  // src/core/acquisitionManager.js
  var DEFAULT_MAX_IN_FLIGHT = 32;
  var DEFAULT_MAX_COOLDOWNS = 64;
  var AcquisitionManager = class {
    #inFlight = /* @__PURE__ */ new Map();
    #cooldowns = /* @__PURE__ */ new Map();
    #contaminatedProfiles = /* @__PURE__ */ new Map();
    #maxInFlight;
    #maxCooldowns;
    #seq = 0;
    #sharedHits = 0;
    #staleRejected = 0;
    constructor({ maxInFlight = DEFAULT_MAX_IN_FLIGHT, maxCooldowns = DEFAULT_MAX_COOLDOWNS } = {}) {
      this.#maxInFlight = Math.max(1, maxInFlight);
      this.#maxCooldowns = Math.max(1, maxCooldowns);
    }
    buildKey({ contextId = null, channel = null, channelEpoch = 0, compatibilityKey = "default" } = {}) {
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
        if (oldest !== void 0) this.#cooldowns.delete(oldest);
      }
      this.#cooldowns.set(profileKey, now + durationMs);
    }
    markContaminated(profileKey, durationMs, now = Date.now()) {
      if (!profileKey || durationMs <= 0) return;
      if (!this.#contaminatedProfiles.has(profileKey) && this.#contaminatedProfiles.size >= this.#maxCooldowns) {
        const oldest = this.#contaminatedProfiles.keys().next().value;
        if (oldest !== void 0) this.#contaminatedProfiles.delete(oldest);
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
      if (!key || typeof executor !== "function") {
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
        const promise = Promise.resolve().then(() => executor({ acquisitionId, channelEpoch })).finally(() => {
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
        signal.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          (result) => {
            signal.removeEventListener("abort", onAbort);
            resolve(result);
          },
          () => {
            signal.removeEventListener("abort", onAbort);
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
        seq: this.#seq
      };
    }
  };

  // src/core/playbackManager.js
  var PlaybackManager = class {
    #playerRegistry;
    #lastSnapshotByPlayer = /* @__PURE__ */ new Map();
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
      let classification = "unknown";
      if (snap.userPaused) {
        classification = "paused-by-user";
      } else if (snap.paused) {
        classification = "paused-auto";
      } else if (snap.progressed || snap.frameProgressed) {
        classification = "playing";
        entry.stateMachine.transition("playing", "progress-verified");
      } else if (snap.bufferedAhead >= 0.25 && snap.readyState >= 3) {
        classification = "stalled";
        this.#stalledChecks += 1;
        entry.stateMachine.transition("stalled", "buffer-without-progress");
      } else if (snap.readyState < 3) {
        classification = "buffering";
        entry.stateMachine.transition("buffering", "low-ready-state");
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
        stalledChecks: this.#stalledChecks
      };
    }
  };

  // src/core/recoveryManager.js
  var DEFAULT_MAX_ATTEMPTS = 3;
  var DEFAULT_COOLDOWN_MS = 2200;
  var DEFAULT_SAFE_MODE_MIN_DWELL_MS = 15e3;
  var DEFAULT_SAFE_MODE_MAX_DWELL_MS = 45e3;
  var DEFAULT_SAFE_MODE_EXIT_STABLE_CHECKS = 4;
  var DEFAULT_SAFE_MODE_EXIT_STABLE_MS = 1e4;
  var SAFE_MODE_THRESHOLDS = Object.freeze({
    "repeated-recovery-failure": 2,
    "decoder-stall": 2,
    "recurring-timeline-incompatibility": 2,
    "repeated-auto-pause": 2,
    "unresolved-recovery-conflict": 2
  });
  function createWatchdogEntry(contextId, channelEpoch) {
    return {
      contextId,
      channelEpoch,
      watchdogState: "normal",
      // normal | issue-detected | recovering | safe-mode | recovered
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
        "repeated-recovery-failure": 0,
        "decoder-stall": 0,
        "recurring-timeline-incompatibility": 0,
        "repeated-auto-pause": 0,
        "unresolved-recovery-conflict": 0
      }
    };
  }
  var RecoveryManager = class {
    #states = /* @__PURE__ */ new Map();
    #watchdogStates = /* @__PURE__ */ new Map();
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
      safeModeExitStableMs = DEFAULT_SAFE_MODE_EXIT_STABLE_MS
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
      entry.watchdogState = "safe-mode";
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
      if (state.inFlight && now - state.lastAttemptAt >= 3e4) {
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
        inFlight: true
      };
      this.#states.set(contextId, next);
      this.#allowedTotal += 1;
      const wd = this.#getOrCreateWatchdog(contextId, channelEpoch);
      if (!wd.safeModeActive) wd.watchdogState = "recovering";
      wd.lastRecoveryAction = "begin-attempt";
      wd.lastEventAt = now;
      return { ...next };
    }
    endAttempt(token, { succeeded = false, cancelled = false, now = Date.now() } = {}) {
      if (!token?.contextId) return false;
      const state = this.#states.get(token.contextId);
      if (!state || state.tokenId !== token.tokenId || state.channelEpoch !== token.channelEpoch || state.generation !== token.generation) {
        this.#staleRejected += 1;
        return false;
      }
      state.inFlight = false;
      const wd = this.#getOrCreateWatchdog(token.contextId, token.channelEpoch);
      if (succeeded) {
        state.attempts = 0;
        state.cooldownUntil = null;
        wd.lastRecoveryOutcome = "succeeded";
        if (!wd.safeModeActive) {
          wd.watchdogState = "recovered";
          wd.lastRecoveredAt = now;
        }
        wd.lastEventAt = now;
      } else if (cancelled) {
        state.attempts = Math.max(0, state.attempts - 1);
        state.cooldownUntil = null;
        wd.lastRecoveryOutcome = "cancelled";
        if (!wd.safeModeActive && wd.watchdogState === "recovering") {
          wd.watchdogState = "normal";
        }
        wd.lastEventAt = now;
      } else {
        wd.lastRecoveryOutcome = "failed";
        wd.lastEventAt = now;
        const exhausted = state.attempts >= this.#maxAttempts;
        this.recordWatchdogSignal({
          contextId: token.contextId,
          channelEpoch: token.channelEpoch,
          trigger: "repeated-recovery-failure",
          forceSafeMode: exhausted,
          now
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
        wd.lastRecoveryOutcome = "stable-confirmed";
        if (!wd.safeModeActive && (wd.watchdogState === "recovered" || wd.watchdogState === "issue-detected")) {
          wd.watchdogState = "normal";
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
      now = Date.now()
    } = {}) {
      if (!contextId || !trigger || !(trigger in SAFE_MODE_THRESHOLDS)) {
        return { activatedSafeMode: false, safeModeActive: false, watchdogState: "normal" };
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
        entry.watchdogState = "issue-detected";
      }
      return {
        activatedSafeMode,
        safeModeActive: entry.safeModeActive,
        safeModeReason: entry.safeModeReason,
        watchdogState: entry.watchdogState,
        signalCount: entry.signalCounts[trigger]
      };
    }
    recordRecoveryConflict({
      contextId,
      channelEpoch = 0,
      requestedOwner = null,
      activeOwner = null,
      now = Date.now()
    } = {}) {
      this.#conflictsPreventedTotal += 1;
      if (!contextId) return { activatedSafeMode: false, safeModeActive: false };
      const entry = this.#getOrCreateWatchdog(contextId, channelEpoch);
      entry.lastRecoveryOwner = activeOwner || entry.lastRecoveryOwner;
      entry.lastRecoveryAction = requestedOwner ? `conflict-deferred:${requestedOwner}` : "conflict-deferred";
      entry.lastEventAt = now;
      return this.recordWatchdogSignal({
        contextId,
        channelEpoch,
        trigger: "unresolved-recovery-conflict",
        recoveryOwner: activeOwner,
        action: entry.lastRecoveryAction,
        now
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
      now = Date.now()
    } = {}) {
      if (!contextId) {
        return { exitedSafeMode: false, safeModeActive: false, watchdogState: "normal" };
      }
      const entry = this.#watchdogStates.get(contextId);
      if (!entry || entry.channelEpoch !== channelEpoch) {
        return { exitedSafeMode: false, safeModeActive: false, watchdogState: "normal" };
      }
      if (!timelineCompatible || !playerValid) {
        entry.consecutiveHealthyChecks = 0;
        entry.stableSinceAt = 0;
        return { exitedSafeMode: false, safeModeActive: entry.safeModeActive, watchdogState: entry.watchdogState };
      }
      if (entry.watchdogState === "normal" && !entry.safeModeActive) {
        return { exitedSafeMode: false, safeModeActive: false, watchdogState: "normal" };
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
          entry.watchdogState = "recovered";
          entry.lastRecoveredAt = now;
          entry.lastRecoveryOutcome = "safe-mode-exited-stable";
          for (const k of Object.keys(entry.signalCounts)) entry.signalCounts[k] = 0;
          this.#safeModeExitsTotal += 1;
          const rState = this.#states.get(contextId);
          if (rState && rState.channelEpoch === channelEpoch && !rState.inFlight) {
            rState.attempts = 0;
            rState.cooldownUntil = null;
          }
          return { exitedSafeMode: true, safeModeActive: false, watchdogState: "recovered" };
        }
        return { exitedSafeMode: false, safeModeActive: true, watchdogState: "safe-mode" };
      }
      if (entry.watchdogState === "recovered" && entry.consecutiveHealthyChecks >= 2) {
        entry.watchdogState = "normal";
        entry.lastTrigger = null;
        return { exitedSafeMode: false, safeModeActive: false, watchdogState: "normal" };
      }
      if ((entry.watchdogState === "issue-detected" || entry.watchdogState === "recovering") && entry.consecutiveHealthyChecks >= 2) {
        entry.watchdogState = "recovered";
        entry.lastRecoveredAt = now;
        entry.lastRecoveryOutcome = "progress-verified";
        for (const k of Object.keys(entry.signalCounts)) entry.signalCounts[k] = 0;
        return { exitedSafeMode: false, safeModeActive: false, watchdogState: "recovered" };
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
      let watchdogState = "normal";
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
          watchdogState = "safe-mode";
          safeModeReason = safeModeReason || entry.safeModeReason;
        } else if (watchdogState !== "safe-mode") {
          if (entry.watchdogState === "recovering") watchdogState = "recovering";
          else if (entry.watchdogState === "issue-detected" && watchdogState !== "recovering") watchdogState = "issue-detected";
          else if (entry.watchdogState === "recovered" && watchdogState === "normal") watchdogState = "recovered";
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
        lastRecoveryOutcome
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
        conflictsPreventedTotal: this.#conflictsPreventedTotal
      };
    }
  };

  // src/core/engine.js
  var GLOBAL_MEDIA_KEYS = /* @__PURE__ */ new Set(["MediaPlayPause", "MediaPause", "MediaPlay", "MediaStop"]);
  var PLAYER_SHORTCUT_KEYS = /* @__PURE__ */ new Set([" ", "k", "K"]);
  var PAUSE_STACK_MAX_FRAMES = 6;
  function sanitizePauseStack(rawStack) {
    if (typeof rawStack !== "string" || !rawStack) return [];
    const frames = [];
    for (const rawLine of rawStack.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line === "Error") continue;
      if (line.includes("taPauseObserverWrapper")) continue;
      const stripped = line.replace(/\?[^\s):]+/g, "").replace(/#[^\s):]+/g, "");
      frames.push(redactString(stripped).slice(0, 180));
      if (frames.length >= PAUSE_STACK_MAX_FRAMES) break;
    }
    return frames;
  }
  var TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
  var PROXY_TIMEOUT_MS = 2500;
  var CLEAN_MASTER_BUDGET_MS = 1200;
  var MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS = 600;
  var MAX_SAFE_TIMELINE_JUMP_SECONDS = 30;
  var STALE_CONTEXT_PRUNE_MS = 3e4;
  var PBP_SCENARIO_A_TIMEOUT_MS = 2e4;
  var PBP_SCENARIO_A_MIN_BUFFER_SECONDS = 0.5;
  var PBP_SCENARIO_A_STABLE_WINDOW_MS = 3e3;
  var PBP_SCENARIO_A_MIN_PROGRESS_SECONDS = 1.5;
  var PBP_SCENARIO_A_MIN_SAMPLES = 3;
  var PBP_SCENARIO_A_POST_RESTORE_WATCH_MS = 3e4;
  var DISJOINT_RESYNC_MIN_RANGE_SECONDS = 2;
  var DISJOINT_RESYNC_MAX_CURRENT_BUFFER_SECONDS = 0.15;
  var RECOVERY_OWNER_LEASE_MS = 6e3;
  var RECOVERY_OWNER_PRIORITY = Object.freeze({
    "pbp-scenario-a": 50,
    "post-ad-recovery": 40,
    "stability-monitor": 30,
    "stall-guard": 20,
    "strict-entry": 10
  });
  var MAX_BUFFER_GAP_SEEK_SECONDS = 1;
  var CLEAN_MASTER_REACQUIRE_COOLDOWN_MS = 3500;
  var CLEAN_MASTER_PROFILE_COOLDOWN_MS = 2e4;
  var QUALITY_RESTORE_COOLDOWN_MS = 1e4;
  var QUALITY_RESTORE_MAX_ATTEMPTS = 6;
  var QUALITY_RESTORE_HANDOFF_TIMEOUT_MS = 12e3;
  var QUALITY_RESTORE_STABILITY_MS = 2e3;
  var AD_HOLD_WINDOW_MS = 7e3;
  var SAFE_WARN_COOLDOWN_MS = 5e3;
  var POST_AD_RECOVERY_MAX_DURATION_MS = 1e4;
  var POST_AD_RECOVERY_POLL_MS = 500;
  var POST_AD_RECOVERY_MAX_ATTEMPTS = 3;
  var POST_AD_RECOVERY_COOLDOWN_MS = 2e3;
  var POST_AD_PROGRESS_THRESHOLD_S = 0.2;
  var POST_AD_AUTO_PAUSE_MAX_RESUMES = 2;
  var STALL_MAX_RECOVERY_ATTEMPTS = 2;
  var STALL_AUTO_PAUSE_RESUME_DELAY_MS = 2500;
  var STALL_RETRY_COOLDOWN_MS = 3e3;
  var STALL_USER_GESTURE_WINDOW_MS = 5e3;
  var MEDIA_CAPABILITY_TOTAL_BUDGET_MS = 180;
  var MEDIA_CAPABILITY_QUERY_TIMEOUT_MS = 120;
  var MEDIA_CAPABILITY_CACHE_LIMIT = 128;
  var MEDIA_CAPABILITY_CACHE_TTL_MS = 5 * 6e4;
  var MEDIA_CAPABILITY_UNKNOWN_TTL_MS = 1e3;
  var MEDIA_CAPABILITY_MAX_IN_FLIGHT = 2;
  var MEDIA_CAPABILITY_CIRCUIT_FAILURE_LIMIT = 2;
  var MEDIA_CAPABILITY_CIRCUIT_OPEN_MS = 1e4;
  var CLEAN_MASTER_PROFILES = [
    { id: "embed", platform: "web", playerType: "embed" },
    { id: "popout", platform: "web", playerType: "popout" },
    { id: "autoplay", platform: "web", playerType: "autoplay" },
    { id: "picture-by-picture", platform: "web", playerType: "picture-by-picture" },
    { id: "android", platform: "android", playerType: "site" }
  ];
  var CLEAN_MASTER_TOKEN_QUERY = `
query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $platform: String!, $playerType: String!) {
  streamPlaybackAccessToken(
    channelName: $login,
    params: { platform: $platform, playerBackend: "mediaplayer", playerType: $playerType }
  ) @include(if: $isLive) {
    value
    signature
    __typename
  }
}
`.trim();
  function resolveManifestUri(rawUri, baseUrl) {
    const trimmed = String(rawUri || "").trim();
    if (!trimmed) return trimmed;
    if (!baseUrl) return trimmed;
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  }
  function parseCodecDetails(rawCodecs) {
    if (!rawCodecs || typeof rawCodecs !== "string") {
      return { raw: null, videoFamily: null, audioFamily: null };
    }
    const tokens = rawCodecs.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    let videoFamily = null;
    let audioFamily = null;
    for (const tok of tokens) {
      if (tok.startsWith("avc1") || tok.startsWith("avc3")) {
        videoFamily = "avc1";
      } else if (tok.startsWith("hev1") || tok.startsWith("hvc1")) {
        videoFamily = "hevc";
      } else if (tok.startsWith("av01")) {
        videoFamily = "av01";
      } else if (tok.startsWith("mp4a")) {
        audioFamily = "mp4a";
      } else if (tok === "opus" || tok.startsWith("opus.")) {
        audioFamily = "opus";
      } else if (tok.startsWith("ac-3") || tok.startsWith("ec-3")) {
        audioFamily = "ac3";
      } else if (tok.startsWith("flac")) {
        audioFamily = "flac";
      } else if (!videoFamily) {
        videoFamily = "unknown";
      }
    }
    return { raw: rawCodecs.trim(), videoFamily, audioFamily };
  }
  function parseMasterRenditions(masterManifest, baseUrl, preferredQuality) {
    const lines = masterManifest.split(/\r?\n/);
    const headerLines = [];
    const mediaTags = [];
    const variants = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("#EXT-X-MEDIA:")) {
        const typeMatch = trimmed.match(/TYPE=([A-Z0-9-]+)/i);
        const groupMatch = trimmed.match(/GROUP-ID="([^"]+)"/i);
        const nameMatch = trimmed.match(/NAME="([^"]+)"/i);
        const langMatch = trimmed.match(/LANGUAGE="([^"]+)"/i);
        const uriMatch = trimmed.match(/URI="([^"]+)"/i);
        const resolvedUri = uriMatch ? resolveManifestUri(uriMatch[1], baseUrl) : null;
        const resolvedLine = uriMatch ? line.replace(/URI="([^"]+)"/i, `URI="${resolvedUri}"`) : line;
        mediaTags.push({
          type: typeMatch ? typeMatch[1].toUpperCase() : null,
          groupId: groupMatch ? groupMatch[1] : null,
          name: nameMatch ? nameMatch[1] : null,
          language: langMatch ? langMatch[1] : null,
          isDefault: /\bDEFAULT=YES\b/i.test(trimmed),
          autoselect: /\bAUTOSELECT=YES\b/i.test(trimmed),
          uri: resolvedUri,
          resolvedLine
        });
        continue;
      }
      if (trimmed.startsWith("#EXT-X-STREAM-INF:")) {
        let nextIdx = i + 1;
        while (nextIdx < lines.length && !lines[nextIdx].trim()) {
          nextIdx += 1;
        }
        const nextUri = lines[nextIdx];
        if (!nextUri || nextUri.trim().startsWith("#")) continue;
        const videoMatch = trimmed.match(/VIDEO="([^"]+)"/i);
        const nameMatch = trimmed.match(/NAME="([^"]+)"/i);
        const audioMatch = trimmed.match(/AUDIO="([^"]+)"/i);
        const bandwidthMatch = trimmed.match(/BANDWIDTH=(\d+)/i);
        const resMatch = trimmed.match(/RESOLUTION=(\d+)x(\d+)/i);
        const fpsMatch = trimmed.match(/FRAME-RATE=([0-9.]+)/i);
        const codecsMatch = trimmed.match(/CODECS="([^"]+)"/i);
        const video = (videoMatch ? videoMatch[1] : nameMatch ? nameMatch[1] : "").toLowerCase();
        const codecs = codecsMatch ? codecsMatch[1] : null;
        const codecDetails = parseCodecDetails(codecs);
        if (video === "audio_only" || codecs && !codecDetails.videoFamily && codecDetails.audioFamily) {
          i = nextIdx;
          continue;
        }
        const width = resMatch ? Number.parseInt(resMatch[1], 10) : null;
        const height = resMatch ? Number.parseInt(resMatch[2], 10) : null;
        const resolution = resMatch ? `${width}x${height}` : null;
        const parsedFps = fpsMatch ? Number.parseFloat(fpsMatch[1]) : null;
        const audioGroup = audioMatch ? audioMatch[1] : null;
        variants.push({
          streamInfLine: line,
          rawUri: nextUri.trim(),
          resolvedUri: resolveManifestUri(nextUri.trim(), baseUrl),
          video,
          name: nameMatch ? nameMatch[1] : null,
          audioGroup,
          audio: audioGroup,
          bandwidth: bandwidthMatch ? Number.parseInt(bandwidthMatch[1], 10) : 0,
          resolution,
          width,
          height,
          frameRate: Number.isFinite(parsedFps) ? parsedFps : null,
          codecs,
          codecDetails
        });
        i = nextIdx;
        continue;
      }
      headerLines.push(line);
    }
    const pref = String(preferredQuality || "chunked").toLowerCase();
    variants.sort((a, b) => {
      const aExact = a.video === pref || pref === "chunked" && a.video === "chunked" ? 1 : 0;
      const bExact = b.video === pref || pref === "chunked" && b.video === "chunked" ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return b.bandwidth - a.bandwidth;
    });
    return { headerLines, mediaTags, variants };
  }
  function buildVerifiedMasterManifest(parsedMaster, verifiedVariants) {
    const referencedAudioGroups = new Set(
      verifiedVariants.map((v) => v.audioGroup).filter(Boolean)
    );
    const out = [...parsedMaster.headerLines];
    for (const media of parsedMaster.mediaTags) {
      if (!media.groupId || referencedAudioGroups.size === 0 || referencedAudioGroups.has(media.groupId)) {
        out.push(media.resolvedLine);
      }
    }
    for (const variant of verifiedVariants) {
      out.push(variant.streamInfLine, variant.resolvedUri);
    }
    return `${out.join("\n")}
`;
  }
  function normalizePlaylistIdentity(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return "";
    try {
      const parsed = new URL(rawUrl, "https://localhost");
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return rawUrl.split("?")[0];
    }
  }
  function resolveMediaPlaylistUris(manifest, baseUrl) {
    if (!baseUrl) return manifest;
    const URI_TAG_RE = /^#(EXT-X-MAP|EXT-X-KEY|EXT-X-PART|EXT-X-PRELOAD-HINT|EXT-X-RENDITION-REPORT):/i;
    return manifest.split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        if (URI_TAG_RE.test(trimmed)) {
          return line.replace(/URI="([^"]+)"/i, (_, rawUri) => `URI="${resolveManifestUri(rawUri, baseUrl)}"`);
        }
        return line;
      }
      return resolveManifestUri(trimmed, baseUrl);
    }).join("\n");
  }
  function findEffectiveTag(parsed, segment, prefix) {
    const segTag = segment?.tags?.find((t) => t.startsWith(prefix));
    if (segTag) return segTag;
    const headerTag = parsed?.headerLines?.find((t) => t.startsWith(prefix));
    return headerTag || null;
  }
  function extractMapInfo(mapTag, baseUrl) {
    if (!mapTag) return null;
    const uriMatch = mapTag.match(/URI="([^"]+)"/i);
    const brMatch = mapTag.match(/BYTERANGE="([^"]+)"/i);
    const rawUri = uriMatch ? uriMatch[1] : "";
    const resolvedUri = rawUri && baseUrl ? resolveManifestUri(rawUri, baseUrl) : rawUri;
    return {
      uri: resolvedUri,
      byteRange: brMatch ? brMatch[1] : null,
      containerExt: resolvedUri ? getSegmentContainerExt(resolvedUri) : ""
    };
  }
  function areMapUrisEquivalent(primaryUri, cleanUri) {
    if (!primaryUri || !cleanUri) return false;
    if (primaryUri === cleanUri) return true;
    try {
      const pUrl = new URL(primaryUri);
      const cUrl = new URL(cleanUri);
      if (pUrl.origin === cUrl.origin && pUrl.pathname === cUrl.pathname) return true;
      const isTwitchMediaHost = (host) => /(?:^|\.)ttvnw\.net$/i.test(host);
      if (isTwitchMediaHost(pUrl.hostname) && isTwitchMediaHost(cUrl.hostname)) {
        const pBase = pUrl.pathname.split("/").filter(Boolean).pop() || "";
        const cBase = cUrl.pathname.split("/").filter(Boolean).pop() || "";
        if (pBase && pBase === cBase && /\.(mp4|m4s|fmp4|cmfv|cmfa)$/i.test(pBase)) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }
  function inferFrameRateFromRenditionLabel(label) {
    const m = String(label || "").trim().toLowerCase().match(/^\d{3,4}p(\d{2,3})$/);
    if (!m) return null;
    const fps = Number.parseFloat(m[1]);
    return Number.isFinite(fps) && fps > 0 ? fps : null;
  }
  function extractKeyInfo(keyTag, baseUrl) {
    if (!keyTag) {
      return { method: "NONE", keyFormat: "identity", keyFormatVersions: "1", iv: null, uri: null };
    }
    const methodMatch = keyTag.match(/METHOD=([A-Z0-9-]+)/i);
    const formatMatch = keyTag.match(/KEYFORMAT="([^"]+)"/i);
    const versionsMatch = keyTag.match(/KEYFORMATVERSIONS="([^"]+)"/i);
    const ivMatch = keyTag.match(/\bIV=(0x[0-9a-f]+)/i);
    const uriMatch = keyTag.match(/\bURI="([^"]+)"/i);
    const rawUri = uriMatch ? uriMatch[1] : null;
    return {
      method: methodMatch ? methodMatch[1].toUpperCase() : "NONE",
      keyFormat: formatMatch ? formatMatch[1].toLowerCase() : "identity",
      keyFormatVersions: versionsMatch ? versionsMatch[1] : "1",
      iv: ivMatch ? ivMatch[1].toLowerCase() : null,
      uri: rawUri && baseUrl ? resolveManifestUri(rawUri, baseUrl) : rawUri
    };
  }
  function getSegmentProgramDateTime(segment, segments, index) {
    if (Number.isFinite(segment?.pdtMs)) return segment.pdtMs;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const previous = segments[cursor];
      if (!Number.isFinite(previous?.pdtMs)) continue;
      let derived = previous.pdtMs;
      for (let next = cursor; next < index; next += 1) {
        const duration = Number(segments[next]?.duration);
        if (!Number.isFinite(duration) || duration <= 0) return null;
        derived += duration * 1e3;
      }
      return derived;
    }
    return null;
  }
  function getEffectiveSegmentTag(parsed, index, prefix) {
    let value = (parsed?.headers || parsed?.headerLines)?.find((tag) => tag.startsWith(prefix)) || null;
    for (let cursor = 0; cursor <= index; cursor += 1) {
      const tag = parsed?.segments?.[cursor]?.tags?.find((item) => item.startsWith(prefix));
      if (tag) value = tag;
    }
    return value;
  }
  function cleanPlaylistHasConsistentMediaFormat(parsedClean, targetUri) {
    if (!parsedClean?.segments?.length) return false;
    const first = parsedClean.segments[0];
    const firstExt = first?.uri ? getSegmentContainerExt(resolveManifestUri(first.uri, targetUri)) : "";
    const firstMapTag = getEffectiveSegmentTag(parsedClean, 0, "#EXT-X-MAP:");
    const firstMap = firstMapTag ? extractMapInfo(firstMapTag, targetUri) : null;
    const firstKey = extractKeyInfo(getEffectiveSegmentTag(parsedClean, 0, "#EXT-X-KEY:"), targetUri);
    for (let index = 0; index < parsedClean.segments.length; index += 1) {
      const segment = parsedClean.segments[index];
      if (!segment?.uri || !Number.isFinite(segment.duration) || segment.duration <= 0 || segment.hasUnresolvedImplicitByterange) return false;
      const ext = getSegmentContainerExt(resolveManifestUri(segment.uri, targetUri));
      if (Boolean(firstExt) !== Boolean(ext) || firstExt && ext !== firstExt) return false;
      const mapTag = getEffectiveSegmentTag(parsedClean, index, "#EXT-X-MAP:");
      if (Boolean(mapTag) !== Boolean(firstMapTag)) return false;
      if (mapTag) {
        const map = extractMapInfo(mapTag, targetUri);
        if (!map?.uri || map.uri !== firstMap?.uri || map.byteRange !== firstMap?.byteRange) return false;
      }
      const key = extractKeyInfo(getEffectiveSegmentTag(parsedClean, index, "#EXT-X-KEY:"), targetUri);
      if (key.method !== firstKey.method || key.keyFormat !== firstKey.keyFormat || key.keyFormatVersions !== firstKey.keyFormatVersions || key.iv !== firstKey.iv || key.uri !== firstKey.uri) return false;
    }
    return true;
  }
  function hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, { includeAllAdPrimaryAnchors = false, primaryBaseUrl = "", diagnostics = null } = {}) {
    if (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence || parsedPrimary.hasInvalidMediaSequence || parsedClean.hasInvalidMediaSequence || parsedPrimary.hasInvalidDiscontinuitySequence || parsedClean.hasInvalidDiscontinuitySequence) {
      if (diagnostics) diagnostics.reason = "missing-or-invalid-sequence-metadata";
      return false;
    }
    const primaryAnchors = parsedPrimary.segments.map((segment, index) => ({
      segment,
      index,
      discontinuityCount: parsedPrimary.segments.slice(0, index + 1).reduce((count, item) => count + (item.tags?.some((tag) => tag === "#EXT-X-DISCONTINUITY") ? 1 : 0), 0),
      pdtMs: getSegmentProgramDateTime(segment, parsedPrimary.segments, index)
    })).filter(({ segment, pdtMs }) => (!segment.isAd || includeAllAdPrimaryAnchors) && Number.isFinite(pdtMs));
    const cleanAnchors = parsedClean.segments.map((segment, index) => ({
      segment,
      index,
      discontinuityCount: parsedClean.segments.slice(0, index + 1).reduce((count, item) => count + (item.tags?.some((tag) => tag === "#EXT-X-DISCONTINUITY") ? 1 : 0), 0),
      pdtMs: getSegmentProgramDateTime(segment, parsedClean.segments, index)
    })).filter(({ segment, pdtMs }) => !segment.isAd && Number.isFinite(pdtMs));
    if (diagnostics) {
      diagnostics.primaryAnchorCount = primaryAnchors.length;
      diagnostics.cleanAnchorCount = cleanAnchors.length;
      diagnostics.rejectedChecks = [];
    }
    if (primaryAnchors.length < 2 || cleanAnchors.length < 2) {
      if (diagnostics) diagnostics.reason = "fewer-than-two-pdt-anchors";
      return false;
    }
    const maxSkewMs = 1e3;
    const rejectedChecks = /* @__PURE__ */ new Set();
    let firstPair = null;
    for (let p = 0; p < primaryAnchors.length - 1; p += 1) {
      for (let c = 0; c < cleanAnchors.length - 1; c += 1) {
        const firstPrimary = primaryAnchors[p];
        const secondPrimary = primaryAnchors[p + 1];
        const firstClean = cleanAnchors[c];
        const secondClean = cleanAnchors[c + 1];
        const firstSequenceOffset = parsedPrimary.mediaSequence + firstPrimary.index - (parsedClean.mediaSequence + firstClean.index);
        const secondSequenceOffset = parsedPrimary.mediaSequence + secondPrimary.index - (parsedClean.mediaSequence + secondClean.index);
        const firstDiscontinuityOffset = parsedPrimary.discontinuitySequence + firstPrimary.discontinuityCount - (parsedClean.discontinuitySequence + firstClean.discontinuityCount);
        const secondDiscontinuityOffset = parsedPrimary.discontinuitySequence + secondPrimary.discontinuityCount - (parsedClean.discontinuitySequence + secondClean.discontinuityCount);
        const pair = {
          primaryIndices: [firstPrimary.index, secondPrimary.index],
          cleanIndices: [firstClean.index, secondClean.index],
          mediaSequenceOffsets: [firstSequenceOffset, secondSequenceOffset],
          discontinuitySequenceOffsets: [firstDiscontinuityOffset, secondDiscontinuityOffset],
          pdtSkewsMs: [firstPrimary.pdtMs - firstClean.pdtMs, secondPrimary.pdtMs - secondClean.pdtMs],
          durationDeltasSeconds: [firstPrimary.segment.duration - firstClean.segment.duration, secondPrimary.segment.duration - secondClean.segment.duration]
        };
        if (!firstPair) firstPair = pair;
        if (firstSequenceOffset !== secondSequenceOffset) {
          rejectedChecks.add("media-sequence-offset-changes-between-anchors");
          continue;
        }
        if (firstDiscontinuityOffset !== secondDiscontinuityOffset) {
          rejectedChecks.add("discontinuity-sequence-offset-changes-between-anchors");
          continue;
        }
        if (Math.abs(firstPrimary.pdtMs - firstClean.pdtMs) > maxSkewMs || Math.abs(secondPrimary.pdtMs - secondClean.pdtMs) > maxSkewMs) {
          rejectedChecks.add("pdt-anchor-skew-exceeds-1000ms");
          continue;
        }
        if (Math.abs(firstPrimary.segment.duration - firstClean.segment.duration) > 0.05 || Math.abs(secondPrimary.segment.duration - secondClean.segment.duration) > 0.05) {
          rejectedChecks.add("anchor-segment-duration-diff-exceeds-50ms");
          continue;
        }
        let initializationAndEncryptionCompatible = true;
        let initializationOrEncryptionReason = null;
        for (const [primaryAnchor, cleanAnchor] of [[firstPrimary, firstClean], [secondPrimary, secondClean]]) {
          const primaryMapTag = getEffectiveSegmentTag(parsedPrimary, primaryAnchor.index, "#EXT-X-MAP:");
          const cleanMapTag = getEffectiveSegmentTag(parsedClean, cleanAnchor.index, "#EXT-X-MAP:");
          if (Boolean(primaryMapTag) !== Boolean(cleanMapTag)) {
            initializationAndEncryptionCompatible = false;
            initializationOrEncryptionReason = "ext-x-map-presence-mismatch";
            break;
          }
          if (primaryMapTag && cleanMapTag) {
            const primaryMap = extractMapInfo(primaryMapTag, primaryBaseUrl);
            const cleanMap = extractMapInfo(cleanMapTag, targetUri);
            if (!primaryMap?.uri || !cleanMap?.uri || !areMapUrisEquivalent(primaryMap.uri, cleanMap.uri) || primaryMap.byteRange !== cleanMap.byteRange || primaryMap.containerExt && cleanMap.containerExt && primaryMap.containerExt !== cleanMap.containerExt) {
              initializationAndEncryptionCompatible = false;
              initializationOrEncryptionReason = "ext-x-map-uri-or-range-mismatch";
              break;
            }
          }
          if (Boolean(primaryAnchor.segment.byteRange) !== Boolean(cleanAnchor.segment.byteRange) || primaryAnchor.segment.hasUnresolvedImplicitByterange || cleanAnchor.segment.hasUnresolvedImplicitByterange || primaryAnchor.segment.byteRange && primaryAnchor.segment.byteRange !== cleanAnchor.segment.byteRange) {
            initializationAndEncryptionCompatible = false;
            initializationOrEncryptionReason = "segment-byte-range-mismatch-or-unresolved";
            break;
          }
          const primaryKeyTag = getEffectiveSegmentTag(parsedPrimary, primaryAnchor.index, "#EXT-X-KEY:");
          const cleanKeyTag = getEffectiveSegmentTag(parsedClean, cleanAnchor.index, "#EXT-X-KEY:");
          const primaryKey = extractKeyInfo(primaryKeyTag, primaryBaseUrl);
          const cleanKey = extractKeyInfo(cleanKeyTag, targetUri);
          if (primaryKey.method !== cleanKey.method || primaryKey.keyFormat !== cleanKey.keyFormat || primaryKey.keyFormatVersions !== cleanKey.keyFormatVersions || primaryKey.iv !== cleanKey.iv || primaryKey.uri && cleanKey.uri && primaryKey.uri !== cleanKey.uri) {
            initializationAndEncryptionCompatible = false;
            initializationOrEncryptionReason = "ext-x-key-method-format-iv-or-key-identity-mismatch";
            break;
          }
        }
        if (!initializationAndEncryptionCompatible) {
          rejectedChecks.add(initializationOrEncryptionReason || "map-key-or-range-mismatch");
          continue;
        }
        const primaryFirstExt = getSegmentContainerExt(firstPrimary.segment.uri);
        const cleanFirstExt = getSegmentContainerExt(resolveManifestUri(firstClean.segment.uri, targetUri));
        const primarySecondExt = getSegmentContainerExt(secondPrimary.segment.uri);
        const cleanSecondExt = getSegmentContainerExt(resolveManifestUri(secondClean.segment.uri, targetUri));
        if (primaryFirstExt && cleanFirstExt && primaryFirstExt !== cleanFirstExt || primarySecondExt && cleanSecondExt && primarySecondExt !== cleanSecondExt) {
          rejectedChecks.add("segment-container-mismatch");
          continue;
        }
        if (!cleanPlaylistHasConsistentMediaFormat(parsedClean, targetUri)) {
          rejectedChecks.add("clean-rendition-media-format-inconsistent");
          continue;
        }
        if (diagnostics) Object.assign(diagnostics, { aligned: true, reason: null, matchedPair: pair });
        return true;
      }
    }
    if (diagnostics) Object.assign(diagnostics, {
      aligned: false,
      reason: rejectedChecks.values().next().value || "no-compatible-consecutive-pdt-anchor-pair",
      rejectedChecks: [...rejectedChecks],
      inspectedPair: firstPair
    });
    return false;
  }
  function getSegmentContainerExt(uri) {
    try {
      const pathname = new URL(uri, "https://example.invalid").pathname.toLowerCase();
      const m = pathname.match(/\.(ts|m4s|mp4|aac|fmp4)$/);
      return m ? m[1] : "";
    } catch {
      return "";
    }
  }
  function sumSegmentDurationsBefore(parsedPlaylist, index) {
    if (!parsedPlaylist?.segments || !Number.isInteger(index) || index <= 0) return 0;
    let total = 0;
    const limit = Math.min(index, parsedPlaylist.segments.length);
    for (let i = 0; i < limit; i += 1) {
      const d = Number(parsedPlaylist.segments[i]?.duration);
      if (Number.isFinite(d) && d > 0) total += d;
    }
    return total;
  }
  function checkTwitchElapsedSecsCompatibility(primaryManifest, cleanManifest, { parsedPrimary = null, parsedClean = null, anchorPair = null } = {}) {
    const pRaw = typeof primaryManifest === "string" ? primaryManifest.match(/#EXT-X-TWITCH-ELAPSED-SECS:([^\r\n]+)/i)?.[1]?.trim() ?? null : null;
    const cRaw = typeof cleanManifest === "string" ? cleanManifest.match(/#EXT-X-TWITCH-ELAPSED-SECS:([^\r\n]+)/i)?.[1]?.trim() ?? null : null;
    if (pRaw === null && cRaw === null) {
      return { status: "unknown", compatible: false, reason: "elapsed-secs-missing-on-both", bothMissing: true, diffSeconds: null, adjustedViaAnchor: false };
    }
    if (pRaw === null || cRaw === null) {
      return { status: "incompatible", compatible: false, reason: "elapsed-secs-present-on-one-side-only", bothMissing: false, diffSeconds: null, adjustedViaAnchor: false };
    }
    const pVal = Number(pRaw);
    const cVal = Number(cRaw);
    if (!Number.isFinite(pVal) || !Number.isFinite(cVal) || pVal < 0 || cVal < 0) {
      return { status: "incompatible", compatible: false, reason: "invalid-elapsed-secs-metadata", bothMissing: false, diffSeconds: null, adjustedViaAnchor: false };
    }
    const rawDiffSeconds = Number(Math.abs(cVal - pVal).toFixed(3));
    if (rawDiffSeconds <= MAX_SAFE_TIMELINE_JUMP_SECONDS) {
      return { status: "compatible", compatible: true, reason: null, bothMissing: false, diffSeconds: rawDiffSeconds, rawDiffSeconds, adjustedViaAnchor: false };
    }
    if (parsedPrimary && parsedClean && anchorPair && Array.isArray(anchorPair.primaryIndices) && Array.isArray(anchorPair.cleanIndices)) {
      const pOffsetSec = sumSegmentDurationsBefore(parsedPrimary, anchorPair.primaryIndices[0]);
      const cOffsetSec = sumSegmentDurationsBefore(parsedClean, anchorPair.cleanIndices[0]);
      const adjustedDiffSeconds = Number(Math.abs(cVal + cOffsetSec - (pVal + pOffsetSec)).toFixed(3));
      if (adjustedDiffSeconds <= MAX_SAFE_TIMELINE_JUMP_SECONDS) {
        return {
          status: "compatible",
          compatible: true,
          reason: null,
          bothMissing: false,
          diffSeconds: adjustedDiffSeconds,
          rawDiffSeconds,
          adjustedViaAnchor: true
        };
      }
      return {
        status: "incompatible",
        compatible: false,
        reason: "elapsed-secs-mismatch",
        bothMissing: false,
        diffSeconds: adjustedDiffSeconds,
        rawDiffSeconds,
        adjustedViaAnchor: true
      };
    }
    return { status: "incompatible", compatible: false, reason: "elapsed-secs-mismatch", bothMissing: false, diffSeconds: rawDiffSeconds, rawDiffSeconds, adjustedViaAnchor: false };
  }
  function areMediaPlaylistsCompatible(parsedPrimary, parsedClean, targetUri, primaryManifest = "", cleanManifest = "", { isPreRoll = false, primaryBaseUrl = "" } = {}) {
    if (!parsedPrimary || !parsedClean || parsedClean.segments.length === 0 || parsedPrimary.segments.length === 0) {
      return false;
    }
    let elapsedCheck = checkTwitchElapsedSecsCompatibility(primaryManifest, cleanManifest);
    const mixedMidRoll = !isPreRoll && parsedPrimary.adSegments > 0 && parsedPrimary.adSegments < parsedPrimary.segments.length;
    const allAdMidRoll = !isPreRoll && parsedPrimary.adSegments === parsedPrimary.segments.length;
    if (elapsedCheck.status === "incompatible") {
      if (elapsedCheck.reason !== "elapsed-secs-mismatch" || isPreRoll) {
        return false;
      }
      const anchorDiag = {};
      let aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, {
        includeAllAdPrimaryAnchors: allAdMidRoll,
        primaryBaseUrl,
        diagnostics: anchorDiag
      });
      if (!aligned && mixedMidRoll && anchorDiag.reason === "fewer-than-two-pdt-anchors" && parsedPrimary.adSegments >= 2 && parsedPrimary.segments.length > parsedClean.segments.length + 4) {
        aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, {
          includeAllAdPrimaryAnchors: true,
          primaryBaseUrl,
          diagnostics: anchorDiag
        });
      }
      if (!aligned || !anchorDiag.matchedPair) {
        return false;
      }
      elapsedCheck = checkTwitchElapsedSecsCompatibility(primaryManifest, cleanManifest, {
        parsedPrimary,
        parsedClean,
        anchorPair: anchorDiag.matchedPair
      });
      if (elapsedCheck.status !== "compatible") {
        return false;
      }
    }
    if (mixedMidRoll) {
      const mixedDiag = {};
      let aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, { primaryBaseUrl, diagnostics: mixedDiag });
      if (!aligned && mixedDiag.reason === "fewer-than-two-pdt-anchors" && parsedPrimary.adSegments >= 2 && parsedPrimary.segments.length > parsedClean.segments.length + 4) {
        aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, {
          includeAllAdPrimaryAnchors: true,
          primaryBaseUrl
        });
      }
      if (parsedClean.adSegments > 0 || !aligned) return false;
      if (parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0 && Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) return false;
      return true;
    }
    const allAdSequenceOffsetIsExtreme = allAdMidRoll && parsedPrimary.hasExplicitMediaSequence && parsedClean.hasExplicitMediaSequence && !parsedPrimary.hasInvalidMediaSequence && !parsedClean.hasInvalidMediaSequence && (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 32 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32 || parsedPrimary.segments.length > parsedClean.segments.length + 4);
    if (allAdSequenceOffsetIsExtreme) {
      const aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, {
        includeAllAdPrimaryAnchors: allAdMidRoll,
        primaryBaseUrl
      });
      if (parsedClean.adSegments > 0 || !aligned) return false;
      if (parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0 && Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) return false;
      return true;
    }
    if (parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0) {
      if (Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) {
        return false;
      }
    }
    const pFirst = parsedPrimary.segments[0];
    const cFirst = parsedClean.segments[0];
    const pMapTag = findEffectiveTag(parsedPrimary, pFirst, "#EXT-X-MAP:");
    const cMapTag = findEffectiveTag(parsedClean, cFirst, "#EXT-X-MAP:");
    if (Boolean(pMapTag) !== Boolean(cMapTag)) return false;
    if (pMapTag && cMapTag) {
      const pMap = extractMapInfo(pMapTag, primaryBaseUrl);
      const cMap = extractMapInfo(cMapTag, targetUri);
      if (!pMap?.uri || !cMap?.uri) return false;
      if (pMap.byteRange !== cMap.byteRange) return false;
      if (pMap.containerExt && cMap.containerExt && pMap.containerExt !== cMap.containerExt) return false;
      if (!areMapUrisEquivalent(pMap.uri, cMap.uri)) return false;
    }
    if (Boolean(pFirst?.byteRange) !== Boolean(cFirst?.byteRange)) return false;
    if (pFirst?.hasUnresolvedImplicitByterange || cFirst?.hasUnresolvedImplicitByterange) return false;
    if (pFirst?.byteRange && cFirst?.byteRange && pFirst.byteRange !== cFirst.byteRange) {
      return false;
    }
    const pKeyTag = findEffectiveTag(parsedPrimary, pFirst, "#EXT-X-KEY:") || primaryManifest.match(/^#EXT-X-KEY:.*$/im)?.[0];
    const cKeyTag = findEffectiveTag(parsedClean, cFirst, "#EXT-X-KEY:") || cleanManifest.match(/^#EXT-X-KEY:.*$/im)?.[0];
    const pKey = extractKeyInfo(pKeyTag, primaryBaseUrl);
    const cKey = extractKeyInfo(cKeyTag, targetUri);
    if (pKey.method !== cKey.method || pKey.keyFormat !== cKey.keyFormat || pKey.keyFormatVersions !== cKey.keyFormatVersions || pKey.iv !== cKey.iv) {
      return false;
    }
    if (cKey.method !== "NONE") {
      if (!cKey.uri || pKey.uri && pKey.uri !== cKey.uri) return false;
      if (cKey.method === "AES-128" && !cKey.iv) {
        if (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence) return false;
        if (parsedPrimary.mediaSequence !== parsedClean.mediaSequence) return false;
      }
    }
    const pExt = pFirst?.uri ? getSegmentContainerExt(pFirst.uri) : "";
    const cExt = cFirst?.uri ? getSegmentContainerExt(resolveManifestUri(cFirst.uri, targetUri)) : "";
    if (pExt && cExt && pExt !== cExt) return false;
    if (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence) {
      return false;
    }
    if (!isPreRoll) {
      if (parsedClean.discontinuitySequence !== parsedPrimary.discontinuitySequence) {
        return false;
      }
      if (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 4 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32) {
        return false;
      }
    }
    const pPdt = pFirst?.pdtMs ?? null;
    const cPdt = cFirst?.pdtMs ?? null;
    if (pPdt !== null && cPdt !== null) {
      const maxPdtSkewMs = isPreRoll ? Math.max(12e3, (parsedPrimary.targetDuration || 2) * 6e3) : Math.max(4e3, (parsedPrimary.targetDuration || 2) * 2e3);
      if (Math.abs(cPdt - pPdt) > maxPdtSkewMs) return false;
      return true;
    }
    return false;
  }
  function inspectFreshIndependentCleanMedia(parsedClean, now = Date.now()) {
    if (!parsedClean || parsedClean.segments.length < 2 || !parsedClean.hasExplicitMediaSequence || parsedClean.hasInvalidMediaSequence || parsedClean.hasInvalidDiscontinuitySequence || parsedClean.adSegments > 0 || parsedClean.footers?.some((tag) => tag.startsWith("#EXT-X-ENDLIST"))) {
      return { valid: false, reason: "not-a-live-clean-media-window" };
    }
    const lastIndex = parsedClean.segments.length - 1;
    const previous = parsedClean.segments[lastIndex - 1];
    const latest = parsedClean.segments[lastIndex];
    if (latest.tags?.some((tag) => tag === "#EXT-X-DISCONTINUITY")) {
      return { valid: false, reason: "latest-clean-window-crosses-discontinuity" };
    }
    const previousPdt = getSegmentProgramDateTime(previous, parsedClean.segments, lastIndex - 1);
    const latestPdt = getSegmentProgramDateTime(latest, parsedClean.segments, lastIndex);
    if (!Number.isFinite(previousPdt) || !Number.isFinite(latestPdt)) {
      return { valid: false, reason: "clean-live-edge-pdt-missing" };
    }
    if (!Number.isFinite(previous.duration) || !Number.isFinite(latest.duration) || previous.duration <= 0 || latest.duration <= 0 || Math.abs(previousPdt + previous.duration * 1e3 - latestPdt) > 250) {
      return { valid: false, reason: "clean-live-edge-pdt-not-contiguous" };
    }
    const liveEdgeMs = latestPdt + latest.duration * 1e3;
    const liveEdgeAgeMs = now - liveEdgeMs;
    const maxLiveEdgeAgeMs = Math.min(12e3, Math.max(4e3, parsedClean.targetDuration * 6e3));
    if (!Number.isFinite(liveEdgeAgeMs) || liveEdgeAgeMs < -1e3 || liveEdgeAgeMs > maxLiveEdgeAgeMs) {
      return { valid: false, reason: "clean-live-edge-stale", liveEdgeAgeMs, maxLiveEdgeAgeMs };
    }
    return { valid: true, liveEdgeAgeMs, maxLiveEdgeAgeMs };
  }
  function inspectCachedCleanMediaForReuse(parsedPrimary, parsedClean, cachedAgeMs, { isPreRoll = false } = {}) {
    if (!parsedClean || !parsedPrimary || !parsedClean.segments.length) return { valid: false, reason: "missing-segments" };
    const targetDuration = Number(parsedClean.targetDuration);
    if (!Number.isFinite(targetDuration) || targetDuration <= 0) return { valid: false, reason: "invalid-target-duration" };
    const maxAgeMs = Math.min(12e3, Math.max(2e3, targetDuration * 3e3));
    if (!Number.isFinite(cachedAgeMs) || cachedAgeMs < 0 || cachedAgeMs > maxAgeMs) return { valid: false, reason: "playlist-cache-age-exceeded", maxAgeMs };
    if (!parsedClean.hasExplicitMediaSequence || parsedClean.hasInvalidMediaSequence || parsedClean.hasInvalidDiscontinuitySequence || parsedClean.adSegments > 0) {
      return { valid: false, reason: "invalid-or-contaminated-playlist" };
    }
    if (parsedClean.trailingTags.some((tag) => tag.startsWith("#EXT-X-PART:") || tag.startsWith("#EXT-X-PRELOAD-HINT:"))) {
      return { valid: false, reason: "stale-ll-hls-tail" };
    }
    const segmentKeys = /* @__PURE__ */ new Set();
    let latestMediaTime = null;
    for (const segment of parsedClean.segments) {
      if (!Number.isFinite(segment.duration) || segment.duration <= 0 || Math.ceil(segment.duration - 1e-6) > targetDuration) {
        return { valid: false, reason: "invalid-segment-duration" };
      }
      let segmentUrl;
      try {
        segmentUrl = new URL(segment.uri);
      } catch {
        return { valid: false, reason: "invalid-segment-url" };
      }
      if (!["http:", "https:"].includes(segmentUrl.protocol) || segmentUrl.username || segmentUrl.password) {
        return { valid: false, reason: "unsafe-segment-url" };
      }
      const identity = `${segmentUrl.href}|${segment.byteRange || ""}`;
      if (segmentKeys.has(identity)) return { valid: false, reason: "duplicate-segment-identity" };
      segmentKeys.add(identity);
      if (segment.pdtMs !== null) latestMediaTime = segment.pdtMs + segment.duration * 1e3;
      else if (latestMediaTime !== null && !segment.tags.some((tag) => tag.startsWith("#EXT-X-DISCONTINUITY"))) {
        latestMediaTime += segment.duration * 1e3;
      } else if (segment.tags.some((tag) => tag.startsWith("#EXT-X-DISCONTINUITY"))) {
        latestMediaTime = null;
      }
      for (const [key, value] of segmentUrl.searchParams) {
        if (!/^(?:exp|expires|expiry)$/i.test(key) || !/^\d{9,16}$/.test(value)) continue;
        const expiry = Number(value) < 1e10 ? Number(value) * 1e3 : Number(value);
        if (Date.now() >= expiry) return { valid: false, reason: "segment-url-expired" };
      }
    }
    if (latestMediaTime !== null) {
      const playlistEdgeAgeMs = Date.now() - latestMediaTime;
      if (playlistEdgeAgeMs < -1e3 || playlistEdgeAgeMs > maxAgeMs) {
        return { valid: false, reason: "program-date-time-live-edge-stale", maxAgeMs };
      }
    }
    for (let index = 1; index < parsedClean.segments.length; index += 1) {
      const previous = parsedClean.segments[index - 1];
      const current = parsedClean.segments[index];
      if (previous.pdtMs === null || current.pdtMs === null) continue;
      if (current.pdtMs < previous.pdtMs) return { valid: false, reason: "program-date-time-moved-backward" };
      const hasDiscontinuity = current.tags.some((tag) => tag.startsWith("#EXT-X-DISCONTINUITY"));
      if (!hasDiscontinuity) {
        const expectedPdt = previous.pdtMs + previous.duration * 1e3;
        if (Math.abs(current.pdtMs - expectedPdt) > Math.max(1500, targetDuration * 750)) {
          return { valid: false, reason: "program-date-time-gap" };
        }
      }
    }
    if (!isPreRoll) {
      if (parsedClean.discontinuitySequence !== parsedPrimary.discontinuitySequence) {
        return { valid: false, reason: "discontinuity-sequence-mismatch" };
      }
      const cleanLastSequence = parsedClean.mediaSequence + parsedClean.segments.length - 1;
      const primaryLastSequence = parsedPrimary.mediaSequence + parsedPrimary.segments.length - 1;
      const sequenceTolerance = Math.max(2, Math.ceil(targetDuration));
      if (cleanLastSequence < primaryLastSequence - sequenceTolerance || cleanLastSequence > primaryLastSequence + sequenceTolerance) {
        return { valid: false, reason: "live-edge-sequence-drift" };
      }
      const cleanLast = parsedClean.segments.at(-1);
      const primaryLast = parsedPrimary.segments.at(-1);
      if (cleanLast?.pdtMs !== null && primaryLast?.pdtMs !== null && Math.abs(cleanLast.pdtMs - primaryLast.pdtMs) > Math.max(4e3, targetDuration * 2e3)) {
        return { valid: false, reason: "live-edge-program-date-time-drift" };
      }
    }
    return { valid: true, reason: null, maxAgeMs };
  }
  var MAX_WORKER_CONTEXTS = 32;
  var AdblockEngine = class {
    constructor({ configStore, logger, nativeFetch }) {
      this.configStore = configStore;
      this.logger = logger;
      this.nativeFetch = nativeFetch;
      this.destroyed = false;
      this.currentChannel = null;
      this.pageChannelAuthoritative = false;
      this.retiredPageChannels = /* @__PURE__ */ new Set();
      this.lastUnchangedManifest = null;
      this.cleanLiveGeneration = 0;
      this.primarySequenceWatermarks = /* @__PURE__ */ new Map();
      this.statusListeners = /* @__PURE__ */ new Set();
      this.stallTimer = null;
      this.stallGuardGeneration = 0;
      this.stalledSince = 0;
      this.stallLastTime = null;
      this.stallLastFrames = null;
      this.stallRecoveryAttempts = 0;
      this.stallPauseSince = 0;
      this.postAdRecoveryTimer = null;
      this.postAdRecoveryMeta = null;
      this.recoveryGeneration = 0;
      this.postAdRecoveryGenerationByContext = /* @__PURE__ */ new Map();
      this.lastNudgeAt = 0;
      this.lastEntryRecoveryAt = 0;
      this.stallPlayRejected = false;
      this.recoveryPlaySequence = 0;
      this.pendingRecoveryPlayByVideo = /* @__PURE__ */ new WeakMap();
      this.latestRecoveryPlayByVideo = /* @__PURE__ */ new WeakMap();
      this.channelSwitchedAt = 0;
      this.channelEntryRecovered = false;
      this.channelEpoch = 0;
      this.globalState = new StateMachine("global", "ready");
      this.mediaContexts = new MediaContextManager({ maxContexts: 64 });
      this.playerRegistry = new PlayerRegistry({
        maxPlayers: 32,
        logger,
        onPlayersChanged: () => {
          if (!this.destroyed && typeof document !== "undefined") {
            this.reconcilePictureByPicturePlayers();
          }
        }
      });
      this.acquisitionManager = new AcquisitionManager({ maxInFlight: 32, maxCooldowns: 64 });
      this.playbackManager = new PlaybackManager({ playerRegistry: this.playerRegistry });
      this.recoveryManager = new RecoveryManager({ maxAttempts: POST_AD_RECOVERY_MAX_ATTEMPTS, cooldownMs: POST_AD_RECOVERY_COOLDOWN_MS });
      this.recoveryTokens = /* @__PURE__ */ new Map();
      this.recoveryContextKeysByMediaContext = /* @__PURE__ */ new Map();
      this.workerRegistry = new WorkerRegistry({
        maxWorkers: MAX_WORKER_CONTEXTS,
        onEvict: (evictedId, evictedRec, reason) => {
          if (evictedRec?.contextId) {
            this.mediaContexts.unbindWorker(evictedRec.contextId, evictedId);
            const mCtx = this.mediaContexts.getContext(evictedRec.contextId);
            if (mCtx && mCtx.workerIds.size === 0) {
              this.mediaContexts.invalidateContext(evictedRec.contextId, reason || "worker-evicted");
            }
          }
        }
      });
      this.mediaCapabilityGeneration = 0;
      this.mediaCapabilityCache = /* @__PURE__ */ new Map();
      this.mediaCapabilityInFlight = /* @__PURE__ */ new Map();
      this.mediaCapabilityLogicalSlots = 0;
      this.mediaCapabilityNativeInFlight = 0;
      this.mediaCapabilityCircuit = { state: "closed", openedAt: 0, consecutiveFailures: 0, probeInFlight: false };
      this.lastAdSignalAt = 0;
      this.adBreakStartedAt = 0;
      this.firstLiveDuringAdAt = 0;
      this.activeAdPlaylistUrl = null;
      this.activeAdRangeIds = /* @__PURE__ */ new Set();
      this.activeAdContext = null;
      this.channelRenditionByUrl = /* @__PURE__ */ new Map();
      this.mediaUrlContexts = /* @__PURE__ */ new Map();
      this.mediaMasterContexts = /* @__PURE__ */ new Map();
      this.sourceQualityMeta = null;
      this.downgradedQualitySince = 0;
      this.lastQualityRestoreAttemptAt = 0;
      this.qualityRestoreAttemptsCount = 0;
      this.downgradePreferredQuality = null;
      this.qualityRestoreHandoff = null;
      this.pendingCleanMasterQualityRestore = null;
      this.qualityRestoreInFlight = false;
      this.qualityHandoffInFlight = false;
      this.holdTimer = null;
      this.lastSafeFallbackWarn = { key: null, at: 0 };
      this.channelAbortController = new AbortController();
      this.channelMasterAcquired = false;
      this.channelTimelineEstablished = false;
      this.channelSwitchAwaitingLiveMedia = false;
      this.cleanMasterAcquisitionSeq = 0;
      this.establishedMasterAcquisitionId = null;
      this.contaminatedAcquisitionId = null;
      this.contaminatedProfileCooldowns = /* @__PURE__ */ new Map();
      this.incompatibleRenditionProfiles = /* @__PURE__ */ new Map();
      this.lastCleanMasterReacquireAt = 0;
      this.lastCleanMasterReacquireAtByContext = /* @__PURE__ */ new Map();
      this.pendingVerifiedCleanMaster = null;
      this._legacyVerifiedCleanMediaHandoff = null;
      this._legacyCleanMediaPreparationInFlight = null;
      this.verifiedCleanMediaHandoffsByContext = /* @__PURE__ */ new Map();
      this.cleanMediaPreparationsByContext = /* @__PURE__ */ new Map();
      this.qualityRestoreByContext = /* @__PURE__ */ new Map();
      this.postAdRecoveryTimersByContext = /* @__PURE__ */ new Map();
      this.postAdRecoveryMetaByContext = /* @__PURE__ */ new Map();
      this.postAdStabilityMonitors = /* @__PURE__ */ new Map();
      this.stallVideoElement = null;
      this.stallVideoListeners = null;
      this.stallVideoContextId = null;
      this.lastVideoWaitingAt = 0;
      this.lastUserGestureAt = 0;
      this.lastMediaKeyAt = 0;
      this.lastMediaSessionPauseAt = 0;
      this.videoPauseOrigin = "unknown";
      this.videoPauseOrigins = /* @__PURE__ */ new WeakMap();
      this.lastPauseAttributionByVideo = /* @__PURE__ */ new WeakMap();
      this.userGestureAttached = false;
      this.onUserGesture = null;
      this.pauseObserverInstalled = false;
      this.origMediaPause = null;
      this.pauseObserverWrapper = null;
      this.origSetActionHandler = null;
      this.mediaSessionWrapper = null;
      this.pbpMutedState = /* @__PURE__ */ new WeakMap();
      this.pbpMutedVideos = /* @__PURE__ */ new Set();
      this.pbpCollapsedState = /* @__PURE__ */ new WeakMap();
      this.pbpCollapsedContainers = /* @__PURE__ */ new Set();
      this.pbpScenarioARecovery = null;
      this.pbpScenarioASequence = 0;
      this.lastPbpScenario = "none";
      this.lastTimelineGapLog = { key: null, at: 0 };
      this.handledDisjointGapSignatures = /* @__PURE__ */ new Map();
      this.lastGapLogKey = null;
      this.blockedAdBreakIds = /* @__PURE__ */ new Set();
      this.detectedAdBreakIds = /* @__PURE__ */ new Set();
      this.processedAdBreakIds = /* @__PURE__ */ new Set();
      this.failedAdBreakIds = /* @__PURE__ */ new Set();
      this.refutedAdBreakIds = /* @__PURE__ */ new Set();
      this.unconfirmedAdBreakIds = /* @__PURE__ */ new Set();
      this.sessionConfirmedAdBreakIds = /* @__PURE__ */ new Set();
      this.sessionAdsBlockedCount = 0;
      this.adBreakSequence = 0;
      this.activeAdBreakKey = null;
      this.activeAdBreakKnownRangeIds = /* @__PURE__ */ new Set();
      this.lastClearedAdBreak = null;
      this.lastProcessedAdBreakKey = null;
      this.lastProcessedAdBreakKeyByContext = /* @__PURE__ */ new Map();
      this.cleanHandoffConfirmBaselineByKey = /* @__PURE__ */ new Map();
      this.adBreakSafeFallbackSeen = /* @__PURE__ */ new Set();
      this.adBreakPlayedClean = /* @__PURE__ */ new Set();
      this.disjointResyncAttemptedByKey = /* @__PURE__ */ new Map();
      this.lastDisjointRejectLog = { key: null, at: 0 };
      this.ptsProbeCache = /* @__PURE__ */ new Map();
      this.mp4InitInfoCache = /* @__PURE__ */ new Map();
      this.verifiedPtsProfileCache = /* @__PURE__ */ new Map();
      this.lastDeliveredCleanHandoffAtByContext = /* @__PURE__ */ new Map();
      this.handoffProgressByContext = /* @__PURE__ */ new Map();
      this.recoveryOwnerByVideo = /* @__PURE__ */ new WeakMap();
      this.#installPauseDiagnostics();
      this.unsubscribeConfig = this.configStore.subscribe((nextCfg) => {
        if (this.destroyed) return;
        this.mediaCapabilityGeneration += 1;
        if (!nextCfg.enabled && this.postAdRecoveryTimer !== null) {
          this.#stopPostAdRecovery("cancelled");
        }
        if (!nextCfg.enabled) {
          for (const contextId of [...this.postAdRecoveryTimersByContext.keys()]) {
            this.#stopPostAdRecovery("cancelled", {}, contextId);
          }
          for (const monitor of [...this.postAdStabilityMonitors.values()]) {
            this.#clearPostAdStabilityMonitor(monitor.contextId);
          }
        }
      });
      const persistedStats = typeof this.configStore.getStats === "function" ? this.configStore.getStats() : null;
      this.persistedConfirmedAdBreakIds = new Set(
        Array.isArray(persistedStats?.confirmedAdBreakIds) ? persistedStats.confirmedAdBreakIds : []
      );
      this.unsubscribeStats = typeof this.configStore.subscribeStats === "function" ? this.configStore.subscribeStats((incoming) => {
        if (this.destroyed || !incoming || typeof incoming !== "object") return;
        const prevGen = this._statsResetGeneration ?? (persistedStats?.resetGeneration ?? 0);
        if ((incoming.resetGeneration ?? 0) > prevGen) {
          this._statsResetGeneration = incoming.resetGeneration;
          this.blockedAdBreakIds.clear();
          this.detectedAdBreakIds.clear();
          this.processedAdBreakIds.clear();
          this.failedAdBreakIds.clear();
          this.refutedAdBreakIds.clear();
          this.unconfirmedAdBreakIds.clear();
          this.sessionConfirmedAdBreakIds.clear();
          this.persistedConfirmedAdBreakIds.clear();
          this.sessionAdsBlockedCount = 0;
          this.#updateStatus({
            adsBlockedCount: 0,
            blockedAdBreaksCount: 0,
            adBreaksDetectedCount: 0,
            adBreaksProcessedCount: 0,
            adBreaksSuppressedCount: 0,
            adBlockingUnconfirmedCount: 0,
            adSuppressionFailedCount: 0,
            sessionAdsBlockedCount: 0,
            adSuppressionOutcome: "none"
          });
          return;
        }
        for (const id of incoming.confirmedAdBreakIds || []) {
          this.persistedConfirmedAdBreakIds.add(id);
        }
        const latest = typeof this.configStore.getStats === "function" ? this.configStore.getStats() : incoming;
        const nextSuppressed = incoming.adBreaksSuppressedCount ?? latest.adBreaksSuppressedCount ?? 0;
        this.#updateStatus({
          adsBlockedCount: nextSuppressed,
          blockedAdBreaksCount: nextSuppressed,
          adBreaksSuppressedCount: nextSuppressed,
          adBreaksDetectedCount: incoming.adBreaksDetectedCount ?? latest.adBreaksDetectedCount ?? 0,
          adBreaksProcessedCount: incoming.adBreaksProcessedCount ?? latest.adBreaksProcessedCount ?? 0,
          adBlockingUnconfirmedCount: incoming.adBlockingUnconfirmedCount ?? latest.adBlockingUnconfirmedCount ?? 0,
          adSuppressionFailedCount: incoming.adSuppressionFailedCount ?? latest.adSuppressionFailedCount ?? 0
        });
      }) : null;
      this._statsResetGeneration = persistedStats?.resetGeneration ?? 0;
      this.status = {
        activeStage: "idle",
        lastChannel: null,
        isAdActive: false,
        secondaryAdActive: false,
        secondaryAdStage: null,
        activeAdContextsCount: 0,
        pbpScenario: "none",
        pbpScenarioARecoveryPhase: "idle",
        pbpMutedCount: 0,
        pbpCollapsedCount: 0,
        handoffPhase: "idle",
        lastTimelineGapSeconds: 0,
        adsBlockedCount: persistedStats?.adBreaksSuppressedCount ?? 0,
        blockedAdBreaksCount: persistedStats?.adBreaksSuppressedCount ?? 0,
        sessionAdsBlockedCount: 0,
        adBreaksDetectedCount: persistedStats?.adBreaksDetectedCount ?? 0,
        adBreaksProcessedCount: persistedStats?.adBreaksProcessedCount ?? 0,
        adBreaksSuppressedCount: persistedStats?.adBreaksSuppressedCount ?? 0,
        adBlockingUnconfirmedCount: persistedStats?.adBlockingUnconfirmedCount ?? 0,
        adSuppressionFailedCount: persistedStats?.adSuppressionFailedCount ?? 0,
        adSuppressionOutcome: "none",
        adBreakLifecycleState: "idle",
        proxyStatus: "disabled",
        // disabled | ok | fallback
        activeProfile: null,
        interceptionMode: "worker-and-main",
        // worker-and-main | restricted-main-thread-only | unavailable
        hlsRequestsDetected: 0,
        hlsPlaylistsRead: 0,
        hlsPlaylistsProcessed: 0,
        hlsProcessingErrors: 0,
        adMarkersDetectedCount: 0,
        adSegmentsClassifiedCount: 0,
        adSegmentsModifiedCount: 0,
        emptyPlaylistCount: 0,
        hasPlayableSegments: true,
        lastPlaylistError: false,
        safeFallbacksTriggered: 0,
        cleanMasterAcquiredCount: 0,
        cleanMasterAttemptsCount: 0,
        cleanMasterVerifiedCount: 0,
        cleanMasterReturnedCount: 0,
        cleanMasterDeliveredCount: 0,
        cleanMasterRejectedAfterAcquireCount: 0,
        cleanMasterPreRollSwapsCount: 0,
        cleanMasterAdaptiveSwapsCount: 0,
        cleanMasterSkippedCount: 0,
        lastCleanMasterSkipReason: null,
        lastCleanMasterOutcome: null,
        lastCleanMasterRejectionReason: null,
        lastCleanMasterCandidateRejections: [],
        cleanMasterCallerCancelledCount: 0,
        cleanMasterContaminatedCount: 0,
        lastCleanMasterProfileId: null,
        bestAcquiredResolution: null,
        bestAcquiredLabel: null,
        isDowngradedQuality: false,
        preferredQuality: "chunked",
        decodedResolution: null,
        qualityRestoreState: "idle",
        // idle | pending | waiting | restored | exhausted | cancelled-user
        qualityRestoredCount: 0,
        qualityRestoreAttemptsCount: 0,
        midRollCleanMediaDeliveredCount: 0,
        lastMidRollCleanMediaReason: null,
        lastMidRollMismatchCounts: null,
        lastAdaptiveSwapDetail: null,
        liveContentRestoredCount: 0,
        unchangedPlaylistHits: 0,
        playlistsModifiedCount: 0,
        recoveryState: "idle",
        // idle | pending | stability-monitoring | stable | unstable | timed-out | cancelled | skipped-paused | failed
        recoveryAttemptsCount: 0,
        recoveryActionsAppliedCount: 0,
        recoverySuccessCount: 0,
        recoveryTimeoutsCount: 0,
        watchdogState: "normal",
        // normal | issue-detected | recovering | safe-mode | recovered
        watchdogTrigger: null,
        safeModeActive: false,
        safeModeReason: null,
        safeModeContextCount: 0,
        safeModeTransitionsCount: 0,
        safeModeExitsCount: 0,
        recoveryConflictsPreventedCount: 0,
        lastPauseOrigin: null,
        lastRecoveryOwner: null,
        lastRecoveryAction: null,
        lastRecoveryOutcome: null,
        playbackOutcome: "unknown",
        // unknown | clean-playlist-only | fallback-original | progress-observed
        hookDiagnostics: {
          masterFetch: 0,
          masterXhr: 0,
          masterWorker: 0,
          mediaFetch: 0,
          mediaXhr: 0,
          mediaWorker: 0,
          redirectedMaster: 0,
          masterProxyMessages: 0,
          workerMasterDelivered: 0,
          workerMediaDelivered: 0,
          workerPostErrors: 0
        },
        networkStats: {
          playerRequestsIntercepted: 0,
          internalNetworkRequests: 0,
          internalRequestsActive: 0,
          internalRequestsSucceeded: 0,
          internalRequestsFailed: 0,
          internalRequestsAborted: 0,
          internalRequestsTimedOut: 0,
          coalescedRequests: 0,
          retryAttempts: 0,
          pendingWorkerRequests: 0,
          staleResultsDiscarded: 0
        }
      };
    }
    setInterceptionMode(mode) {
      if (!mode || this.status.interceptionMode === mode) return;
      this.#updateStatus({ interceptionMode: mode });
    }
    recordPlayerRequestIntercepted() {
      this.#bumpNetworkStats({ playerRequestsIntercepted: 1 });
    }
    adjustPendingWorkerRequests(delta) {
      this.#bumpNetworkStats({ pendingWorkerRequests: delta });
    }
    #indexMasterRenditions(masterUrl, manifest) {
      const parsed = parseMasterRenditions(manifest, masterUrl);
      const setBounded = (key, entry) => {
        if (!key) return;
        if (this.channelRenditionByUrl.size >= 32 && !this.channelRenditionByUrl.has(key)) {
          const oldest = this.channelRenditionByUrl.keys().next().value;
          if (oldest !== void 0) this.channelRenditionByUrl.delete(oldest);
        }
        this.channelRenditionByUrl.set(key, entry);
      };
      for (const media of parsed.mediaTags) {
        if (media.type === "AUDIO" && media.uri) {
          setBounded(normalizePlaylistIdentity(media.uri), {
            rendition: "audio_only",
            isAudioOnly: true,
            groupId: media.groupId || null,
            name: media.name || null,
            language: media.language || null,
            indexedFromMaster: true
          });
        }
      }
      for (const variant of parsed.variants) {
        const h = variant.height ?? 0;
        const fps = variant.frameRate ?? 0;
        const bw = variant.bandwidth ?? 0;
        if (!this.sourceQualityMeta || h > this.sourceQualityMeta.height || h === this.sourceQualityMeta.height && fps > this.sourceQualityMeta.frameRate || h === this.sourceQualityMeta.height && fps === this.sourceQualityMeta.frameRate && bw > this.sourceQualityMeta.bandwidth) {
          if (h > 0 || bw > 0) {
            this.sourceQualityMeta = {
              height: h,
              frameRate: fps,
              bandwidth: bw,
              label: variant.video || null,
              resolution: variant.resolution || null
            };
          }
        }
        setBounded(normalizePlaylistIdentity(variant.resolvedUri), {
          rendition: variant.video || null,
          name: variant.name || null,
          isAudioOnly: false,
          codecs: variant.codecs || null,
          codecDetails: variant.codecDetails || parseCodecDetails(variant.codecs),
          resolution: variant.resolution || null,
          width: variant.width ?? null,
          height: variant.height ?? null,
          frameRate: variant.frameRate ?? null,
          audio: variant.audioGroup || null,
          audioGroup: variant.audioGroup || null,
          bandwidth: variant.bandwidth || 0,
          indexedFromMaster: true
        });
      }
      const mappedChannel = extractChannelFromUrl(masterUrl);
      if (mappedChannel && isMasterPlaylist(manifest)) {
        this.#mapMediaContextFromMaster(masterUrl, manifest, mappedChannel);
      }
    }
    #mapMediaContextFromMaster(masterUrl, manifest, channel, workerId = null) {
      if (!masterUrl || !isMasterPlaylist(manifest)) return null;
      let context = null;
      if (workerId) {
        const rec = this.workerRegistry.getWorker(workerId);
        context = rec?.contextId ? this.mediaContexts.resolveContext({
          contextId: rec.contextId,
          workerId,
          channelEpoch: rec.channelEpoch
        }) : null;
      } else if (channel) {
        const masterKey = normalizePlaylistIdentity(masterUrl);
        const existing = this.mediaMasterContexts.get(masterKey);
        context = existing ? this.mediaContexts.resolveContext({ contextId: existing.contextId, channelEpoch: existing.channelEpoch }) : null;
        if (!context) {
          context = this.mediaContexts.createContext({ channel, channelEpoch: this.channelEpoch, masterUrl });
          if (context) {
            if (this.mediaMasterContexts.size >= 64 && !this.mediaMasterContexts.has(masterKey)) {
              this.mediaMasterContexts.delete(this.mediaMasterContexts.keys().next().value);
            }
            this.mediaMasterContexts.set(masterKey, { contextId: context.id, channelEpoch: context.channelEpoch });
          }
        }
        if (context.channel !== channel || context.channelEpoch !== this.channelEpoch) {
          this.mediaContexts.invalidateContext(context.id, "master-context-reassigned");
          this.mediaMasterContexts.delete(masterKey);
          context = this.mediaContexts.createContext({ channel, channelEpoch: this.channelEpoch, masterUrl });
          if (context) this.mediaMasterContexts.set(masterKey, { contextId: context.id, channelEpoch: context.channelEpoch });
        }
      }
      if (!context) return null;
      const parsed = parseMasterRenditions(manifest, masterUrl);
      const sourceVariant = [...parsed.variants].filter((variant) => Number(variant.height || 0) > 0).sort((a, b) => (b.height || 0) - (a.height || 0) || (b.frameRate || 0) - (a.frameRate || 0))[0];
      if (sourceVariant) {
        context.sourceQualityMeta = {
          height: sourceVariant.height || 0,
          frameRate: sourceVariant.frameRate || 0,
          bandwidth: sourceVariant.bandwidth || 0,
          label: sourceVariant.video || null,
          resolution: sourceVariant.resolution || null
        };
      }
      for (const uri of [
        ...parsed.variants.map((item) => item.resolvedUri),
        ...parsed.mediaTags.map((item) => item.uri).filter(Boolean)
      ]) {
        const key = normalizePlaylistIdentity(uri);
        const previous = this.mediaUrlContexts.get(key);
        if (previous && previous.contextId !== context.id) {
          const previousContext = this.mediaContexts.resolveContext({ contextId: previous.contextId, channelEpoch: previous.channelEpoch });
          if (!previousContext || previousContext.channelEpoch !== this.channelEpoch) {
            this.mediaUrlContexts.set(key, { contextId: context.id, channelEpoch: context.channelEpoch, ambiguous: false });
          } else {
            previous.ambiguous = true;
            this.mediaUrlContexts.set(key, previous);
          }
        } else if (!previous?.ambiguous) {
          if (this.mediaUrlContexts.size >= 256 && !this.mediaUrlContexts.has(key)) {
            this.mediaUrlContexts.delete(this.mediaUrlContexts.keys().next().value);
          }
          this.mediaUrlContexts.set(key, { contextId: context.id, channelEpoch: context.channelEpoch, ambiguous: false });
          this.mediaContexts.linkMediaToMaster(context.id, uri, masterUrl);
        }
      }
      return context;
    }
    #resolveMediaContext(url, workerId = null) {
      if (workerId) {
        const rec = this.workerRegistry.getWorker(workerId);
        return rec?.contextId ? this.mediaContexts.resolveContext({
          contextId: rec.contextId,
          workerId,
          channelEpoch: rec.channelEpoch
        }) : null;
      }
      const relation = this.mediaUrlContexts.get(normalizePlaylistIdentity(url));
      if (!relation || relation.ambiguous) return null;
      const context = this.mediaContexts.resolveContext({ contextId: relation.contextId, channelEpoch: relation.channelEpoch });
      if (!context) this.mediaUrlContexts.delete(normalizePlaylistIdentity(url));
      return context;
    }
    #getMappedChannel(url) {
      const relation = this.mediaUrlContexts.get(normalizePlaylistIdentity(url));
      if (!relation || relation.ambiguous) return null;
      const context = this.mediaContexts.resolveContext({ contextId: relation.contextId, channelEpoch: relation.channelEpoch });
      if (!context) this.mediaUrlContexts.delete(normalizePlaylistIdentity(url));
      return context?.channel || null;
    }
    #getPlaybackContextId(contextId) {
      if (!contextId || !this.mediaContexts.getContext(contextId)) return null;
      return this.mediaContexts.size <= 1 ? null : contextId;
    }
    attachDocument(documentRef, lifecycleScope = null) {
      this.playerRegistry.attach(documentRef, lifecycleScope);
      return this.playerRegistry.size;
    }
    #bindContextToPrimaryPlayer(contextId) {
      const context = this.mediaContexts.getContext(contextId);
      if (!context || context.playerIds.size > 0) return context?.playerIds.size > 0;
      this.playerRegistry.scan();
      const ownedPlayerIds = /* @__PURE__ */ new Set();
      let activeAdContexts = 0;
      let totalContexts = 0;
      for (const candidateContext of this.mediaContexts.getAllContexts?.() || []) {
        totalContexts += 1;
        if (candidateContext.adState?.isAdActive || candidateContext.adState?.primaryAdActive) activeAdContexts += 1;
        if (candidateContext.id !== contextId) {
          for (const playerId2 of candidateContext.playerIds || []) ownedPlayerIds.add(playerId2);
        }
      }
      const isAdContext = Boolean(context.adState?.isAdActive || context.adState?.primaryAdActive);
      if (isAdContext && activeAdContexts > 1) return false;
      if (!isAdContext && totalContexts > 1 && activeAdContexts > 0) return false;
      const players = this.playerRegistry.getPlayers().filter((entry) => {
        try {
          const video = entry.element;
          if (!video || video.isConnected === false || ownedPlayerIds.has(entry.id) || video.dataset?.taIgnore || video.getAttribute?.("aria-hidden") === "true") return false;
          const container = entry.containerElement;
          if (!container || container.isConnected === false) return false;
          const rect = container.getBoundingClientRect?.() || video.getBoundingClientRect?.();
          return Boolean(rect && Number(rect.width) > 0 && Number(rect.height) > 0);
        } catch {
          return false;
        }
      }).map((entry) => {
        try {
          const rect = entry.containerElement.getBoundingClientRect?.() || entry.element.getBoundingClientRect?.();
          return { entry, area: Number(rect.width) * Number(rect.height) };
        } catch {
          return { entry, area: 0 };
        }
      }).sort((a, b) => b.area - a.area);
      if (players.length === 0) return false;
      const adContainers = isAdContext ? players.filter(({ entry }) => {
        try {
          return Boolean(entry.containerElement.querySelector?.([
            '[data-a-target="commercial-break-overlay"]',
            '[data-a-target="ad-countdown"]',
            '[data-a-target="video-ad-label"]',
            '[data-a-target="video-ad-countdown"]',
            '[data-a-target="video-ad-learn-more"]',
            '[data-a-target*="ad-learn-more"]',
            '[data-a-target="ad-Visit-Advertiser-Link"]',
            '[data-a-target="turbo-ad-free-upsell"]',
            '[data-a-target*="turbo-upsell"]',
            '[data-a-target*="turbo-promo"]',
            '[data-a-target*="pbp-ad"]',
            '[data-test-selector="ad-banner-default-text"]',
            '[data-test-selector="sad-overlay"]',
            '[data-test-selector*="video-ad-upsell"]',
            '[data-test-selector="sda-container"]'
          ].join(", ")));
        } catch {
          return false;
        }
      }) : [];
      const pbpSidePlayers = players.filter(({ entry }) => entry.classification === "pbp-side");
      const explicitlyClassifiedMainPlayers = players.filter(({ entry }) => entry.classification === "main");
      let selected = adContainers.length === 1 ? adContainers[0] : null;
      if (!selected && isAdContext && pbpSidePlayers.length === 1 && explicitlyClassifiedMainPlayers.length === 0) {
        selected = pbpSidePlayers[0];
      }
      if (!selected && explicitlyClassifiedMainPlayers.length === 1) selected = explicitlyClassifiedMainPlayers[0];
      if (!selected && !isAdContext && players.length === 1 && players[0].entry.classification !== "pbp-side") {
        selected = players[0];
      }
      if (!selected && isAdContext && players.length === 1) selected = players[0];
      if (!selected && players.length > 1 && players[0].area >= players[1].area * 3 && (isAdContext || players[0].entry.classification !== "pbp-side")) {
        selected = players[0];
      }
      if (!selected) return false;
      const playerId = selected.entry.id;
      if (!this.playerRegistry.bindContext(playerId, contextId) || !this.mediaContexts.bindPlayer(contextId, playerId)) return false;
      this.reconcilePictureByPicturePlayers();
      return true;
    }
    #isNodeCosmeticallyHidden(node, stopRoot = null) {
      if (!node) return true;
      const getComputed = typeof document !== "undefined" && typeof document.defaultView?.getComputedStyle === "function" ? document.defaultView.getComputedStyle.bind(document.defaultView) : typeof globalThis.getComputedStyle === "function" ? globalThis.getComputedStyle : null;
      let cur = node;
      for (let depth = 0; cur && depth < 12; depth += 1) {
        const marker = String(cur.getAttribute?.("data-ta-cosmetic-hidden") || "");
        if (marker === "1" || marker.startsWith("ta-cosmetic-")) return true;
        if (cur.getAttribute?.("aria-hidden") === "true") return true;
        if (cur.style?.display === "none" || cur.style?.visibility === "hidden") return true;
        if (getComputed) {
          try {
            const cs = getComputed(cur);
            if (cs && (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0)) {
              return true;
            }
          } catch {
          }
        }
        if (cur === stopRoot) break;
        cur = cur.parentElement || null;
      }
      return false;
    }
    #hasSeparateVisibleAdVideo(root) {
      if (!root || typeof root.querySelectorAll !== "function") return false;
      try {
        const adVideos = root.querySelectorAll('video[data-a-target*="ad-video"]');
        for (const adVideo of adVideos || []) {
          if (!adVideo || adVideo.isConnected === false) continue;
          if (adVideo.paused || adVideo.error) continue;
          if (this.#isNodeCosmeticallyHidden(adVideo, root)) continue;
          return true;
        }
      } catch {
        return false;
      }
      return false;
    }
    #containerHasExplicitAdOverlay(container) {
      if (!container) return false;
      const selector = [
        '[data-a-target="commercial-break-overlay"]',
        '[data-a-target="ad-countdown"]',
        '[data-a-target="video-ad-label"]',
        '[data-a-target="video-ad-countdown"]',
        '[data-a-target="video-ad-learn-more"]',
        '[data-a-target*="ad-learn-more"]',
        '[data-a-target="ad-Visit-Advertiser-Link"]',
        '[data-a-target="turbo-ad-free-upsell"]',
        '[data-a-target*="turbo-upsell"]',
        '[data-a-target*="turbo-promo"]',
        '[data-a-target*="pbp-ad"]',
        '[data-test-selector="ad-banner-default-text"]',
        '[data-test-selector="sad-overlay"]',
        '[data-test-selector*="video-ad-upsell"]',
        '[data-test-selector="sda-container"]'
      ].join(", ");
      try {
        if (typeof container.querySelectorAll === "function") {
          const nodes = container.querySelectorAll(selector);
          for (const node of nodes || []) {
            if (!node || node.isConnected === false) continue;
            if (String(node.tagName || "").toUpperCase() === "VIDEO") continue;
            if (this.#isNodeCosmeticallyHidden(node, container)) continue;
            return true;
          }
          return false;
        }
        const single = container.querySelector?.(selector);
        return Boolean(single && single.isConnected !== false && String(single.tagName || "").toUpperCase() !== "VIDEO" && !this.#isNodeCosmeticallyHidden(single, container));
      } catch {
        return false;
      }
    }
    #restorePbpMutedVideo(video) {
      if (!video) return false;
      const saved = this.pbpMutedState.get(video);
      if (!saved) return false;
      try {
        if (video.dataset?.taPbpMuted === "1") {
          video.muted = saved.origMuted;
          delete video.dataset.taPbpMuted;
        }
        if (video.dataset?.taPbpPaused === "1") {
          delete video.dataset.taPbpPaused;
          if (!saved.origPaused && typeof video.play === "function") {
            const p = video.play();
            if (p && typeof p.catch === "function") p.catch(() => {
            });
          }
        }
      } catch {
      }
      this.pbpMutedState.delete(video);
      this.pbpMutedVideos.delete(video);
      return true;
    }
    #restorePbpCollapsedContainer(container) {
      if (!container) return false;
      const saved = this.pbpCollapsedState.get(container);
      if (!saved) return false;
      try {
        if (container.getAttribute?.("data-ta-pbp-collapsed") === "1") {
          container.removeAttribute?.("data-ta-pbp-collapsed");
        }
      } catch {
      }
      this.pbpCollapsedState.delete(container);
      this.pbpCollapsedContainers.delete(container);
      return true;
    }
    #restorePbpMutedVideos() {
      for (const video of [...this.pbpMutedVideos]) {
        this.#restorePbpMutedVideo(video);
      }
      this.pbpMutedVideos.clear();
      for (const container of [...this.pbpCollapsedContainers]) {
        this.#restorePbpCollapsedContainer(container);
      }
      this.pbpCollapsedContainers.clear();
      this.pbpScenarioARecovery = null;
      if (this.lastPbpScenario !== "none" || this.status.pbpScenarioARecoveryPhase !== "idle") {
        this.lastPbpScenario = "none";
        this.#updateStatus({ pbpScenario: "none", pbpScenarioARecoveryPhase: "idle", pbpMutedCount: 0, pbpCollapsedCount: 0 });
      }
    }
    #readBufferAheadForVideo(video) {
      if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length <= 0) return null;
      const currentTime = Number(video.currentTime);
      if (!Number.isFinite(currentTime) || currentTime < 0) return null;
      try {
        for (let i = 0; i < video.buffered.length; i += 1) {
          const start = Number(video.buffered.start(i));
          const end = Number(video.buffered.end(i));
          if (Number.isFinite(start) && Number.isFinite(end) && start <= currentTime + 0.1 && end >= currentTime - 0.1) {
            return Math.max(0, end - currentTime);
          }
        }
        return 0;
      } catch {
        return null;
      }
    }
    #setScenarioAPhase(recovery, nextPhase, extra = {}) {
      if (!recovery || recovery.phase === nextPhase) return;
      const prevPhase = recovery.phase;
      recovery.phase = nextPhase;
      this.#updateStatus({ pbpScenarioARecoveryPhase: nextPhase });
      if (nextPhase === "detected") {
        this.logger.info("Engine", "PbP Scenario A detected", {
          recoveryId: recovery.id,
          mainPlayerId: recovery.mainPlayerId,
          sidePlayerId: recovery.sidePlayerId,
          contextId: recovery.mainContextId,
          channel: recovery.channel,
          ...extra
        });
      } else if (nextPhase === "recovering-main") {
        this.logger.info("Engine", "PbP Scenario A main-player recovery started", {
          recoveryId: recovery.id,
          mainPlayerId: recovery.mainPlayerId,
          sidePlayerId: recovery.sidePlayerId,
          contextId: recovery.mainContextId,
          ...extra
        });
      } else if (nextPhase === "progress-confirmed") {
        this.logger.info("Engine", "PbP Scenario A main-player playback progress confirmed", {
          recoveryId: recovery.id,
          mainPlayerId: recovery.mainPlayerId,
          contextId: recovery.mainContextId,
          ...extra
        });
      } else if (nextPhase === "main-restored") {
        this.logger.info("Engine", "PbP Scenario A main player restored", {
          recoveryId: recovery.id,
          mainPlayerId: recovery.mainPlayerId,
          sidePlayerId: recovery.sidePlayerId,
          ...extra
        });
      } else if (nextPhase === "side-deactivated") {
        this.logger.info("Engine", "PbP Scenario A side player safely deactivated", {
          recoveryId: recovery.id,
          sidePlayerId: recovery.sidePlayerId,
          ...extra
        });
      } else if (nextPhase === "layout-restored") {
        this.logger.info("Engine", "PbP Scenario A normal layout restored", {
          recoveryId: recovery.id,
          mainPlayerId: recovery.mainPlayerId,
          sidePlayerId: recovery.sidePlayerId,
          ...extra
        });
      } else if (nextPhase === "recovery-failed-side-preserved") {
        const mainEl = this.playerRegistry?.getPlayer?.(recovery.mainPlayerId)?.element || null;
        this.#releaseRecoveryOwner(mainEl, "pbp-scenario-a");
        this.logger.warn("Engine", "PbP Scenario A recovery failed", {
          recoveryId: recovery.id,
          from: prevPhase,
          mainPlayerId: recovery.mainPlayerId,
          sidePlayerId: recovery.sidePlayerId,
          reason: extra.reason || "unknown"
        });
        this.logger.info("Engine", "PbP Scenario A working side player preserved for safety", {
          recoveryId: recovery.id,
          sidePlayerId: recovery.sidePlayerId,
          reason: extra.reason || "unknown"
        });
      }
    }
    #getCurrentAdBreakKey(channel, requestEpoch, parsedPrimary = null) {
      const incomingAllIds = Array.isArray(parsedPrimary?.adRangeIds) && parsedPrimary.adRangeIds.length > 0 ? [...parsedPrimary.adRangeIds].filter(Boolean).sort() : null;
      const incomingRangeIds = incomingAllIds ? incomingAllIds.slice(0, 4) : null;
      if (this.activeAdBreakKey) {
        if (incomingAllIds && !this.activeAdBreakKey.endsWith(`|break_${this.adBreakSequence}`)) {
          const prefix = `${channel || "unknown"}|${requestEpoch}|`;
          if (this.activeAdBreakKey.startsWith(prefix)) {
            const activeIds = this.activeAdBreakKey.slice(prefix.length).split(",").filter(Boolean);
            const hasOverlap = incomingAllIds.some(
              (id) => activeIds.includes(id) || this.activeAdBreakKnownRangeIds.has(id)
            );
            if (hasOverlap) {
              for (const id of incomingAllIds) this.activeAdBreakKnownRangeIds.add(id);
              return this.activeAdBreakKey;
            }
            this.activeAdBreakKey = `${prefix}${incomingRangeIds.join(",")}`;
            this.activeAdBreakKnownRangeIds = new Set(incomingAllIds);
            return this.activeAdBreakKey;
          }
        }
        return this.activeAdBreakKey;
      }
      const rangeIds = incomingRangeIds ? incomingRangeIds.join(",") : this.activeAdContext?.adRangeIds?.size ? [...this.activeAdContext.adRangeIds].sort().slice(0, 4).join(",") : null;
      if (rangeIds) {
        if (this.lastClearedAdBreak && this.lastClearedAdBreak.channel === (channel || "unknown") && this.lastClearedAdBreak.epoch === requestEpoch && Date.now() - this.lastClearedAdBreak.clearedAt <= 15e3 && (incomingAllIds || []).some((id) => this.lastClearedAdBreak.rangeIds.has(id))) {
          this.activeAdBreakKey = this.lastClearedAdBreak.key;
          this.activeAdBreakKnownRangeIds = /* @__PURE__ */ new Set([
            ...this.lastClearedAdBreak.rangeIds,
            ...incomingAllIds || []
          ]);
          return this.activeAdBreakKey;
        }
        this.activeAdBreakKey = `${channel || "unknown"}|${requestEpoch}|${rangeIds}`;
        this.activeAdBreakKnownRangeIds = new Set(incomingAllIds || [...this.activeAdContext?.adRangeIds || []]);
        return this.activeAdBreakKey;
      }
      this.adBreakSequence += 1;
      this.activeAdBreakKey = `${channel || "unknown"}|${requestEpoch}|break_${this.adBreakSequence}`;
      this.activeAdBreakKnownRangeIds = /* @__PURE__ */ new Set();
      return this.activeAdBreakKey;
    }
    #isContextBoundOnlyToSidePlayer(contextId) {
      if (!contextId) return false;
      const ctx = this.mediaContexts?.getContext?.(contextId);
      if (!ctx || !ctx.playerIds || ctx.playerIds.size === 0) return false;
      let hasSide = false;
      for (const pid of ctx.playerIds) {
        const entry = this.playerRegistry?.getPlayer?.(pid);
        if (!entry) continue;
        if (entry.classification === "pbp-side") hasSide = true;
        else return false;
      }
      return hasSide && this.#findPrimaryVideo(false, null) !== null;
    }
    #hasMainPlayerVisibleAdLabel(contextId = null) {
      if (typeof document === "undefined") return false;
      const video = this.#findPrimaryVideo(false, contextId);
      const entry = video ? this.playerRegistry?.getPlayerByElement?.(video) : null;
      if (entry?.classification === "pbp-side") return false;
      const root = video?.closest?.('[data-a-target="video-player"], .video-player') || null;
      if (!root || typeof root.querySelectorAll !== "function") return false;
      const nodes = root.querySelectorAll(
        '[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"], [data-a-target="ad-countdown-timer"]'
      );
      for (const node of nodes || []) {
        if (!node || node.isConnected === false) continue;
        if (node.closest?.('[data-a-target*="pbp"], [data-test-selector*="pbp"], .picture-by-picture-player')) continue;
        if (node.getAttribute?.("data-ta-cosmetic-hidden") === "1") continue;
        if (this.#isNodeCosmeticallyHidden(node, root)) continue;
        const text = String(node.textContent || "").trim();
        if (text.length > 0) return true;
      }
      return false;
    }
    #maybeConfirmActiveCleanHandoffSuppression(adBreakKey, contextId = null, now = Date.now()) {
      if (!adBreakKey || !this.processedAdBreakIds.has(adBreakKey)) return false;
      if (this.adBreakSafeFallbackSeen.has(adBreakKey) || this.failedAdBreakIds.has(adBreakKey)) {
        return false;
      }
      if (this.#isContextBoundOnlyToSidePlayer(contextId)) return false;
      const video = this.#findPrimaryVideo(false, contextId);
      const mainRoot = video?.closest?.('[data-a-target="video-player"], .video-player') || null;
      if (this.#hasSeparateVisibleAdVideo(mainRoot)) {
        if (this.blockedAdBreakIds.has(adBreakKey)) {
          this.#refuteAdBreakSuppressed(adBreakKey, "separate-ad-video-playing", { contextId });
        }
        return false;
      }
      const activeHandoff = this.#getVerifiedHandoff(contextId);
      const hasActiveCleanHandoff = Boolean(
        activeHandoff && activeHandoff.deliveryConfirmed === true && this.status.activeStage === "stage-2-clean-master"
      );
      if (this.#hasMainPlayerVisibleAdLabel(contextId)) {
        if (this.blockedAdBreakIds.has(adBreakKey)) {
          this.#refuteAdBreakSuppressed(adBreakKey, "visible-main-player-ad-label", { contextId });
        }
        return false;
      }
      if (this.blockedAdBreakIds.has(adBreakKey)) return false;
      if (!hasActiveCleanHandoff) {
        return false;
      }
      if (!video) return false;
      const entry = this.playerRegistry?.getPlayerByElement?.(video);
      if (entry?.classification === "pbp-side") return false;
      if (video.paused || video.error) return false;
      const readyState = Number.isFinite(Number(video.readyState)) ? Number(video.readyState) : 0;
      const curTime = Number(video.currentTime);
      if (!Number.isFinite(curTime) || curTime < 0) return false;
      const curFrames = this.#getDecodedFrameCount(video);
      const baseline = this.cleanHandoffConfirmBaselineByKey.get(adBreakKey);
      if (!baseline || baseline.video !== video) {
        if (this.cleanHandoffConfirmBaselineByKey.size >= 64) {
          const oldest = this.cleanHandoffConfirmBaselineByKey.keys().next().value;
          if (oldest !== void 0) this.cleanHandoffConfirmBaselineByKey.delete(oldest);
        }
        this.cleanHandoffConfirmBaselineByKey.set(adBreakKey, {
          video,
          time: curTime,
          frames: curFrames,
          at: now
        });
        return false;
      }
      const deltaTime = curTime - baseline.time;
      if (deltaTime < 0 || deltaTime > MAX_SAFE_TIMELINE_JUMP_SECONDS) {
        baseline.time = curTime;
        baseline.frames = curFrames;
        baseline.at = now;
        return false;
      }
      const framesAvailable = curFrames !== null && baseline.frames !== null;
      const framesAdvanced = framesAvailable && curFrames > baseline.frames;
      const elapsedMs = Math.max(0, now - baseline.at);
      if (readyState >= 3 && deltaTime >= 2 && elapsedMs >= 2e3 && (!framesAvailable || framesAdvanced)) {
        return this.#confirmAdBreakSuppressed(adBreakKey, {
          reason: "clean-handoff-playback-confirmed",
          elapsedMs,
          deltaSeconds: Number(deltaTime.toFixed(3)),
          decodedFramesDelta: framesAvailable ? curFrames - baseline.frames : null
        });
      }
      return false;
    }
    #inferRecoveryOwner(context = "") {
      const c = String(context || "");
      if (c.startsWith("pbp-scenario-a")) return "pbp-scenario-a";
      if (c.startsWith("post-ad")) return "post-ad-recovery";
      if (c.startsWith("late-post-ad") || c.startsWith("automatic-ad-handoff")) return "stability-monitor";
      if (c.startsWith("strict-entry")) return "strict-entry";
      return "stall-guard";
    }
    #claimRecoveryOwner(video, owner, contextId = null, leaseMs = RECOVERY_OWNER_LEASE_MS) {
      if (!video || typeof video !== "object") return false;
      const now = Date.now();
      const cur = this.recoveryOwnerByVideo.get(video);
      const reqPriority = RECOVERY_OWNER_PRIORITY[owner] ?? 0;
      if (cur && cur.epoch === this.channelEpoch && now < cur.expiresAt && cur.owner !== owner) {
        if (cur.owner === "pbp-scenario-a" && this.pbpScenarioARecovery?.phase === "recovery-failed-side-preserved") {
          this.recoveryOwnerByVideo.delete(video);
        } else {
          const curPriority = RECOVERY_OWNER_PRIORITY[cur.owner] ?? 0;
          if (reqPriority < curPriority) {
            const wdKey = this.#getWatchdogContextKey(contextId);
            const conflictResult = this.recoveryManager.recordRecoveryConflict({
              contextId: wdKey,
              channelEpoch: this.channelEpoch,
              requestedOwner: owner,
              activeOwner: cur.owner,
              now
            });
            this.#syncWatchdogStatus();
            this.logger.debug("Engine", "Recovery action deferred (owned by higher-priority coordinator)", {
              requestedOwner: owner,
              activeOwner: cur.owner,
              contextId,
              remainingLeaseMs: Math.max(0, cur.expiresAt - now),
              safeModeActive: conflictResult.safeModeActive
            });
            return false;
          }
        }
      }
      this.recoveryOwnerByVideo.set(video, {
        owner,
        contextId,
        epoch: this.channelEpoch,
        acquiredAt: now,
        expiresAt: now + Math.max(500, leaseMs)
      });
      return true;
    }
    #releaseRecoveryOwner(video, owner) {
      if (!video || typeof video !== "object") return;
      const cur = this.recoveryOwnerByVideo.get(video);
      if (cur && (!owner || cur.owner === owner)) {
        this.recoveryOwnerByVideo.delete(video);
      }
    }
    #getWatchdogContextKey(contextId = null) {
      if (contextId) {
        return this.recoveryContextKeysByMediaContext.get(contextId) || contextId;
      }
      if (this.currentChannel) {
        return `ch:${String(this.currentChannel).toLowerCase()}`;
      }
      return null;
    }
    #syncWatchdogStatus() {
      if (this.destroyed) return;
      const summary = this.recoveryManager.getGlobalWatchdogSummary(this.channelEpoch);
      const changed = this.status.watchdogState !== summary.watchdogState || this.status.watchdogTrigger !== summary.watchdogTrigger || this.status.safeModeActive !== summary.safeModeActive || this.status.safeModeReason !== summary.safeModeReason || this.status.safeModeContextCount !== summary.safeModeContextCount || this.status.safeModeTransitionsCount !== summary.safeModeTransitionsCount || this.status.safeModeExitsCount !== summary.safeModeExitsCount || this.status.recoveryConflictsPreventedCount !== summary.recoveryConflictsPreventedCount || this.status.lastPauseOrigin !== summary.lastPauseOrigin || this.status.lastRecoveryOwner !== summary.lastRecoveryOwner || this.status.lastRecoveryAction !== summary.lastRecoveryAction || this.status.lastRecoveryOutcome !== summary.lastRecoveryOutcome;
      if (!changed) return;
      this.#updateStatus(summary);
    }
    getWatchdogSafeModeState(contextId = null) {
      if (contextId) {
        return this.recoveryManager.getWatchdogState(this.#getWatchdogContextKey(contextId), this.channelEpoch);
      }
      return this.recoveryManager.getGlobalWatchdogSummary(this.channelEpoch);
    }
    #getPersistentAdBreakDedupKey(adBreakKey) {
      if (!adBreakKey || typeof adBreakKey !== "string") return null;
      const parts = adBreakKey.split("|");
      if (parts.length < 3) return null;
      const channel = parts[0];
      const rest = parts.slice(2).join("|");
      if (!rest || /^break_\d+$/.test(rest)) return null;
      return `${channel}|${rest}`.slice(0, 256);
    }
    #getPlayerIdsForContext(contextId) {
      if (!contextId) return [];
      const ctx = this.mediaContexts?.getContext?.(contextId);
      return ctx?.playerIds ? [...ctx.playerIds] : [];
    }
    #applyStatSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== "object") return;
      const nextSuppressed = snapshot.adBreaksSuppressedCount ?? this.status.adBreaksSuppressedCount;
      this.#updateStatus({
        adsBlockedCount: nextSuppressed,
        blockedAdBreaksCount: nextSuppressed,
        adBreaksSuppressedCount: nextSuppressed,
        adBreaksDetectedCount: snapshot.adBreaksDetectedCount ?? this.status.adBreaksDetectedCount,
        adBreaksProcessedCount: snapshot.adBreaksProcessedCount ?? this.status.adBreaksProcessedCount,
        adBlockingUnconfirmedCount: snapshot.adBlockingUnconfirmedCount ?? this.status.adBlockingUnconfirmedCount,
        adSuppressionFailedCount: snapshot.adSuppressionFailedCount ?? this.status.adSuppressionFailedCount
      });
    }
    #recordStatEvent(metric, adBreakKey = null, state = 1, wasConfirmed = false) {
      if (typeof this.configStore.recordStatEvent !== "function") {
        this.#persistStats();
        return null;
      }
      const persistentKey = this.#getPersistentAdBreakDedupKey(adBreakKey);
      const snap = this.configStore.recordStatEvent({
        metric,
        eventKey: persistentKey,
        state,
        delta: 1,
        resetGeneration: this._statsResetGeneration ?? 0,
        wasConfirmed
      });
      const hasStorage = typeof this.configStore.hasStatsStorage === "function" ? this.configStore.hasStatsStorage() : Boolean(this.configStore.hasPrivateStorage?.() || this.configStore.localStorageRef);
      if (snap && hasStorage) this.#applyStatSnapshot(snap);
      return snap;
    }
    #persistStats({ mode = "merge" } = {}) {
      if (typeof this.configStore.saveStats !== "function") return;
      const confirmedList = [...this.persistedConfirmedAdBreakIds];
      const boundedIds = confirmedList.length > 200 ? confirmedList.slice(confirmedList.length - 200) : confirmedList;
      this.configStore.saveStats({
        adBreaksDetectedCount: this.status.adBreaksDetectedCount,
        adBreaksProcessedCount: this.status.adBreaksProcessedCount,
        adBreaksSuppressedCount: this.status.adBreaksSuppressedCount,
        adBlockingUnconfirmedCount: this.status.adBlockingUnconfirmedCount,
        adSuppressionFailedCount: this.status.adSuppressionFailedCount,
        confirmedAdBreakIds: boundedIds,
        resetGeneration: this._statsResetGeneration ?? 0
      }, { mode });
    }
    resetStats() {
      this.blockedAdBreakIds.clear();
      this.detectedAdBreakIds.clear();
      this.processedAdBreakIds.clear();
      this.failedAdBreakIds.clear();
      this.refutedAdBreakIds.clear();
      this.unconfirmedAdBreakIds.clear();
      this.sessionConfirmedAdBreakIds.clear();
      this.persistedConfirmedAdBreakIds.clear();
      this.sessionAdsBlockedCount = 0;
      this.adBreakSafeFallbackSeen.clear();
      this.adBreakPlayedClean.clear();
      this.cleanHandoffConfirmBaselineByKey.clear();
      this.lastProcessedAdBreakKeyByContext.clear();
      this.lastProcessedAdBreakKey = null;
      this.activeAdBreakKey = null;
      this.activeAdBreakKnownRangeIds = /* @__PURE__ */ new Set();
      this.lastClearedAdBreak = null;
      if (typeof this.configStore.resetStats === "function") {
        const resetSnapshot = this.configStore.resetStats();
        if (resetSnapshot && Number.isFinite(Number(resetSnapshot.resetGeneration))) {
          this._statsResetGeneration = Number(resetSnapshot.resetGeneration);
        }
      }
      this.#updateStatus({
        adsBlockedCount: 0,
        blockedAdBreaksCount: 0,
        sessionAdsBlockedCount: 0,
        adBreaksDetectedCount: 0,
        adBreaksProcessedCount: 0,
        adBreaksSuppressedCount: 0,
        adBlockingUnconfirmedCount: 0,
        adSuppressionFailedCount: 0,
        adSuppressionOutcome: "none"
      });
    }
    #markAdBreakDetected(adBreakKey) {
      if (!adBreakKey || this.detectedAdBreakIds.has(adBreakKey)) return false;
      if (this.detectedAdBreakIds.size >= 500) {
        this.detectedAdBreakIds.delete(this.detectedAdBreakIds.values().next().value);
      }
      this.detectedAdBreakIds.add(adBreakKey);
      return true;
    }
    #recordBlockedAdBreak(adBreakKey, source, details = {}) {
      if (!adBreakKey) return false;
      if (this.processedAdBreakIds.has(adBreakKey)) return false;
      if (this.processedAdBreakIds.size >= 500) {
        const oldest = this.processedAdBreakIds.values().next().value;
        if (oldest !== void 0) this.processedAdBreakIds.delete(oldest);
      }
      this.processedAdBreakIds.add(adBreakKey);
      const nextProcessed = this.status.adBreaksProcessedCount + 1;
      this.#updateStatus({
        adBreaksProcessedCount: nextProcessed,
        adSuppressionOutcome: "pending"
      });
      this.#recordStatEvent("p", adBreakKey, 1);
      this.logger.info("Engine", "Ad break processed (awaiting playback confirmation)", {
        adBreakKey,
        persistentDedupKey: this.#getPersistentAdBreakDedupKey(adBreakKey),
        source,
        confirmed: false,
        outcomeReason: "awaiting-playback-confirmation",
        statsDelta: { processedDelta: 1, blockedDelta: 0, sessionBlockedDelta: 0 },
        dedupDecision: "accepted-new-processed-break",
        playerIds: this.#getPlayerIdsForContext(details.contextId || null),
        adBreaksProcessedCount: nextProcessed,
        ...details
      });
      return true;
    }
    #refuteAdBreakSuppressed(adBreakKey, reason, details = {}) {
      if (!adBreakKey || !this.blockedAdBreakIds.has(adBreakKey)) return false;
      this.blockedAdBreakIds.delete(adBreakKey);
      const persistentKey = this.#getPersistentAdBreakDedupKey(adBreakKey);
      if (persistentKey) this.persistedConfirmedAdBreakIds.delete(persistentKey);
      let nextSession = this.sessionAdsBlockedCount;
      const sessionDelta = this.sessionConfirmedAdBreakIds.delete(adBreakKey) ? -1 : 0;
      if (sessionDelta < 0) {
        nextSession = Math.max(0, nextSession - 1);
        this.sessionAdsBlockedCount = nextSession;
      }
      this.#addBoundedSetEntry(this.adBreakSafeFallbackSeen, adBreakKey, 500);
      if (this.refutedAdBreakIds.size >= 500) {
        this.refutedAdBreakIds.delete(this.refutedAdBreakIds.values().next().value);
      }
      this.refutedAdBreakIds.add(adBreakKey);
      let nextFailed = this.status.adSuppressionFailedCount;
      if (!this.failedAdBreakIds.has(adBreakKey)) {
        if (this.failedAdBreakIds.size >= 500) {
          this.failedAdBreakIds.delete(this.failedAdBreakIds.values().next().value);
        }
        this.failedAdBreakIds.add(adBreakKey);
        nextFailed += 1;
      }
      const nextSuppressed = Math.max(0, this.status.adBreaksSuppressedCount - 1);
      this.#updateStatus({
        adBreaksSuppressedCount: nextSuppressed,
        blockedAdBreaksCount: nextSuppressed,
        adsBlockedCount: nextSuppressed,
        sessionAdsBlockedCount: nextSession,
        adSuppressionFailedCount: nextFailed,
        adSuppressionOutcome: "refuted"
      });
      this.#recordStatEvent("s", adBreakKey, 0, true);
      this.#recordStatEvent("f", adBreakKey, 1);
      this.logger.warn("Engine", "Previously confirmed ad suppression refuted by later ad evidence", {
        adBreakKey,
        persistentDedupKey: persistentKey,
        reason,
        confirmed: false,
        outcomeReason: reason,
        statsDelta: { blockedDelta: -1, sessionBlockedDelta: sessionDelta, failedDelta: 1 },
        dedupDecision: "refuted-previously-confirmed",
        playerIds: this.#getPlayerIdsForContext(details.contextId || null),
        adBreaksSuppressedCount: nextSuppressed,
        adSuppressionFailedCount: nextFailed,
        ...details
      });
      return true;
    }
    #markAdBreakFailed(adBreakKey, reason, details = {}) {
      if (!adBreakKey) return false;
      if (this.blockedAdBreakIds.has(adBreakKey)) {
        return this.#refuteAdBreakSuppressed(adBreakKey, reason, details);
      }
      this.#addBoundedSetEntry(this.adBreakSafeFallbackSeen, adBreakKey, 500);
      if (this.failedAdBreakIds.has(adBreakKey)) return false;
      if (this.failedAdBreakIds.size >= 500) {
        this.failedAdBreakIds.delete(this.failedAdBreakIds.values().next().value);
      }
      this.failedAdBreakIds.add(adBreakKey);
      const nextFailed = this.status.adSuppressionFailedCount + 1;
      this.#updateStatus({
        adSuppressionFailedCount: nextFailed,
        adSuppressionOutcome: "failed"
      });
      this.#recordStatEvent("f", adBreakKey, 1);
      this.logger.info("Engine", "Ad break suppression rejected/failed", {
        adBreakKey,
        persistentDedupKey: this.#getPersistentAdBreakDedupKey(adBreakKey),
        reason,
        confirmed: false,
        outcomeReason: reason,
        statsDelta: { blockedDelta: 0, failedDelta: 1 },
        dedupDecision: "marked-failed",
        playerIds: this.#getPlayerIdsForContext(details.contextId || null),
        adSuppressionFailedCount: nextFailed,
        ...details
      });
      return true;
    }
    #markAdBreakUnconfirmed(adBreakKey, reason, details = {}) {
      if (!adBreakKey) return false;
      if (this.blockedAdBreakIds.has(adBreakKey) || this.failedAdBreakIds.has(adBreakKey) || this.unconfirmedAdBreakIds.has(adBreakKey)) {
        return false;
      }
      if (!this.processedAdBreakIds.has(adBreakKey)) return false;
      if (this.unconfirmedAdBreakIds.size >= 500) {
        this.unconfirmedAdBreakIds.delete(this.unconfirmedAdBreakIds.values().next().value);
      }
      this.unconfirmedAdBreakIds.add(adBreakKey);
      const nextUnconfirmed = (this.status.adBlockingUnconfirmedCount ?? 0) + 1;
      this.#updateStatus({
        adBlockingUnconfirmedCount: nextUnconfirmed,
        adSuppressionOutcome: "unconfirmed"
      });
      this.#recordStatEvent("u", adBreakKey, 1);
      this.logger.info("Engine", "Ad break ended without confirmed suppression or failure", {
        adBreakKey,
        persistentDedupKey: this.#getPersistentAdBreakDedupKey(adBreakKey),
        confirmed: false,
        outcomeReason: reason,
        statsDelta: { blockedDelta: 0, unconfirmedDelta: 1 },
        dedupDecision: "marked-unconfirmed",
        playerIds: this.#getPlayerIdsForContext(details.contextId || null),
        adBlockingUnconfirmedCount: nextUnconfirmed,
        ...details
      });
      return true;
    }
    #confirmAdBreakSuppressed(adBreakKey, evidence = {}) {
      const key = adBreakKey || this.lastProcessedAdBreakKey;
      if (!key) return false;
      if (!this.processedAdBreakIds.has(key)) return false;
      if (this.adBreakSafeFallbackSeen.has(key) || this.failedAdBreakIds.has(key)) {
        this.logger.info("Engine", "Ad break suppression not counted (safe-fallback/failure occurred)", {
          adBreakKey: key,
          outcome: "failed",
          confirmed: false,
          dedupDecision: "rejected-prior-failure"
        });
        return false;
      }
      if (this.blockedAdBreakIds.has(key)) return false;
      const persistentKey = this.#getPersistentAdBreakDedupKey(key);
      if (persistentKey && this.persistedConfirmedAdBreakIds.has(persistentKey)) {
        this.blockedAdBreakIds.add(key);
        this.logger.debug("Engine", "Ad break suppression deduplicated across reload/tab", {
          adBreakKey: key,
          persistentDedupKey: persistentKey,
          confirmed: true,
          dedupDecision: "skipped-persisted-duplicate",
          statsDelta: { blockedDelta: 0, sessionBlockedDelta: 0 }
        });
        return false;
      }
      if (this.blockedAdBreakIds.size >= 500) {
        this.blockedAdBreakIds.delete(this.blockedAdBreakIds.values().next().value);
      }
      this.blockedAdBreakIds.add(key);
      if (this.sessionConfirmedAdBreakIds.size >= 500) {
        this.sessionConfirmedAdBreakIds.delete(this.sessionConfirmedAdBreakIds.values().next().value);
      }
      this.sessionConfirmedAdBreakIds.add(key);
      if (persistentKey) {
        if (this.persistedConfirmedAdBreakIds.size >= 200) {
          this.persistedConfirmedAdBreakIds.delete(this.persistedConfirmedAdBreakIds.values().next().value);
        }
        this.persistedConfirmedAdBreakIds.add(persistentKey);
      }
      const nextCount = this.status.adBreaksSuppressedCount + 1;
      const nextSession = this.sessionAdsBlockedCount + 1;
      this.sessionAdsBlockedCount = nextSession;
      this.#updateStatus({
        adBreaksSuppressedCount: nextCount,
        blockedAdBreaksCount: nextCount,
        adsBlockedCount: nextCount,
        sessionAdsBlockedCount: nextSession,
        adSuppressionOutcome: "confirmed"
      });
      this.#recordStatEvent("s", key, 1);
      this.logger.info("Engine", "Ad break suppression confirmed", {
        adBreakKey: key,
        persistentDedupKey: persistentKey,
        confirmed: true,
        outcomeReason: evidence.reason || "playback-confirmed",
        statsDelta: { blockedDelta: 1, sessionBlockedDelta: 1 },
        dedupDecision: "accepted-new-confirmed-break",
        playerIds: this.#getPlayerIdsForContext(evidence.contextId || null),
        adBreaksSuppressedCount: nextCount,
        sessionAdsBlockedCount: nextSession,
        ...evidence
      });
      return true;
    }
    #logDisjointReject(reason, details = {}) {
      this.lastDisjointRejectReason = reason;
      const now = Date.now();
      if (this.lastDisjointRejectLog.key === reason && now - this.lastDisjointRejectLog.at < 1e4) return;
      this.lastDisjointRejectLog = { key: reason, at: now };
      this.logger.debug("Engine", "Disjoint MSE timeline buffer resync rejected", { reason, ...details });
    }
    #tryRecoverDisjointTimelineBuffer(video, context, { allowDuringAdWithoutCleanSource = false } = {}) {
      this.lastDisjointRejectReason = null;
      if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length < 2) {
        this.lastDisjointRejectReason = "fewer-than-two-buffered-ranges";
        return false;
      }
      if (video.error || video.isConnected === false) return false;
      if (video.seeking) {
        this.#logDisjointReject("video-seeking-in-progress", { context });
        return false;
      }
      const readyState = Number(video.readyState || 0);
      if (readyState < 1 || Number(video.networkState || 0) === 3) {
        this.#logDisjointReject("media-not-ready-or-network-error", { context, readyState });
        return false;
      }
      const entry = this.playerRegistry.getPlayerByElement(video);
      if (entry?.userPaused === true) {
        this.#logDisjointReject("user-paused", { context, playerId: entry?.id || null });
        return false;
      }
      if (entry?.classification === "pbp-side") {
        this.#logDisjointReject("side-player-excluded", { context, playerId: entry?.id || null });
        return false;
      }
      const ctxId = entry?.contextId || null;
      const ctx = ctxId ? this.mediaContexts.getContext(ctxId) : null;
      const adActiveOnTarget = Boolean(ctx?.adState?.isAdActive || ctx?.adState?.primaryAdActive);
      const hasCleanSource = this.#hasCurrentVerifiedCleanHandoff(Date.now(), ctxId);
      if (adActiveOnTarget && !hasCleanSource && !allowDuringAdWithoutCleanSource) {
        this.#logDisjointReject("ad-active-without-clean-source", { context, contextId: ctxId });
        return false;
      }
      if (ctx?.adState?.activeStage === "safe-fallback") {
        this.#logDisjointReject("safe-fallback-ad-range-unverified", { context, contextId: ctxId });
        return false;
      }
      const owner = this.#inferRecoveryOwner(context);
      const currentTime = Number(video.currentTime);
      if (!Number.isFinite(currentTime) || currentTime < 0) return false;
      const gapInfo = this.#getDisjointTimelineGap(video);
      if (!gapInfo) return false;
      const ranges = [];
      try {
        for (let i = 0; i < video.buffered.length; i += 1) {
          const start = Number(video.buffered.start(i));
          const end = Number(video.buffered.end(i));
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return false;
          ranges.push({ start, end });
        }
      } catch {
        return false;
      }
      const currentRange = ranges.find(({ start, end }) => start <= currentTime + 0.05 && end >= currentTime - 0.05) || null;
      const currentBufferAhead = currentRange ? Math.max(0, currentRange.end - currentTime) : 0;
      if (currentBufferAhead > DISJOINT_RESYNC_MAX_CURRENT_BUFFER_SECONDS) return false;
      const candidateRanges = ranges.filter(({ start, end }) => {
        const dur = end - start;
        return start - currentTime >= MAX_SAFE_TIMELINE_JUMP_SECONDS && dur >= DISJOINT_RESYNC_MIN_RANGE_SECONDS && dur <= MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS;
      });
      const nextRange = candidateRanges.length > 0 ? candidateRanges[candidateRanges.length - 1] : null;
      if (!nextRange) {
        this.#logDisjointReject("no-valid-live-target-range", { context, currentTime: Number(currentTime.toFixed(3)) });
        return false;
      }
      const target = Math.min(nextRange.start + 0.05, nextRange.end - 0.5);
      if (!Number.isFinite(target) || target <= currentTime) return false;
      if (video.seekable && Number.isInteger(video.seekable.length) && video.seekable.length > 0) {
        let withinSeekable = false;
        try {
          for (let i = 0; i < video.seekable.length; i += 1) {
            const s = Number(video.seekable.start(i));
            const e = Number(video.seekable.end(i));
            if (Number.isFinite(s) && Number.isFinite(e) && target >= s && target <= e) {
              withinSeekable = true;
              break;
            }
          }
        } catch {
          withinSeekable = true;
        }
        if (!withinSeekable) {
          this.#logDisjointReject("target-outside-seekable", { context, target: Number(target.toFixed(3)) });
          return false;
        }
      }
      const gapKey = `${entry?.id || "main"}:${gapInfo.prevEnd}:${gapInfo.nextStart}`;
      const now = Date.now();
      const lastAttemptAt = this.disjointResyncAttemptedByKey.get(gapKey) || 0;
      if (now - lastAttemptAt < CLEAN_MASTER_PROFILE_COOLDOWN_MS) return false;
      const prevOwnerEntry = this.recoveryOwnerByVideo.get(video);
      const hadSameOwner = Boolean(
        prevOwnerEntry && prevOwnerEntry.epoch === this.channelEpoch && now < prevOwnerEntry.expiresAt && prevOwnerEntry.owner === owner
      );
      if (!this.#claimRecoveryOwner(video, owner, ctxId, Math.min(RECOVERY_OWNER_LEASE_MS, 2500))) {
        return false;
      }
      if (this.disjointResyncAttemptedByKey.size >= 64) {
        const oldestKey = this.disjointResyncAttemptedByKey.keys().next().value;
        if (oldestKey !== void 0) this.disjointResyncAttemptedByKey.delete(oldestKey);
      }
      this.disjointResyncAttemptedByKey.set(gapKey, now);
      const newRangeDuration = nextRange.end - nextRange.start;
      try {
        video.currentTime = target;
      } catch {
        if (!hadSameOwner) this.#releaseRecoveryOwner(video, owner);
        return false;
      }
      this.logger.warn("Engine", "Disjoint MSE timeline buffer resync attempted", {
        context,
        owner,
        playerId: entry?.id || null,
        contextId: ctxId,
        fromTime: Number(currentTime.toFixed(3)),
        toTime: Number(target.toFixed(3)),
        gapSeconds: Number((nextRange.start - currentTime).toFixed(3)),
        newRangeStart: Number(nextRange.start.toFixed(3)),
        newRangeEnd: Number(nextRange.end.toFixed(3)),
        newRangeDuration: Number(newRangeDuration.toFixed(3))
      });
      this.#updateStatus({
        lastTimelineGapSeconds: Number((nextRange.start - currentTime).toFixed(3))
      });
      return true;
    }
    #startOrUpdateScenarioARecovery({ mainEntry, mainEl, mainCtx, side, sideEl }) {
      const now = Date.now();
      const existing = this.pbpScenarioARecovery;
      const isSameActive = existing && existing.epoch === this.channelEpoch && existing.channel === this.currentChannel && existing.sidePlayerId === side.id && existing.phase !== "layout-restored";
      const cleanHandoff = this.#getVerifiedHandoff(mainCtx?.id || null);
      const hasCleanSource = Boolean(
        cleanHandoff && cleanHandoff.channel === this.currentChannel && cleanHandoff.epoch === this.channelEpoch
      );
      if (!isSameActive) {
        const recovery = {
          id: ++this.pbpScenarioASequence,
          epoch: this.channelEpoch,
          channel: this.currentChannel,
          mainPlayerId: mainEntry.id,
          mainContextId: mainCtx?.id || null,
          sidePlayerId: side.id,
          phase: "idle",
          startedAt: now,
          baselineTime: Number.isFinite(Number(mainEl?.currentTime)) ? Number(mainEl.currentTime) : null,
          baselineFrames: this.#getDecodedFrameCount(mainEl),
          baselineBufferAhead: this.#readBufferAheadForVideo(mainEl),
          progressWindowStartAt: 0,
          progressLastTime: null,
          progressLastFrames: null,
          progressSampleCount: 0,
          playRetryRequested: false,
          playRetryCount: 0,
          lastBufferHealthy: false,
          hasLoggedSourceState: false
        };
        this.pbpScenarioARecovery = recovery;
        this.#setScenarioAPhase(recovery, "detected", {
          hasCleanSource,
          baselineTime: recovery.baselineTime,
          baselineFrames: recovery.baselineFrames,
          baselineBufferAhead: recovery.baselineBufferAhead
        });
        if (hasCleanSource) {
          this.logger.info("Engine", "PbP Scenario A compatible clean source available", {
            recoveryId: recovery.id,
            contextId: recovery.mainContextId,
            profileId: cleanHandoff.profileId || null
          });
          this.#setScenarioAPhase(recovery, "recovering-main", { source: "verified-clean-handoff" });
          if (mainEl && !mainEntry.userPaused) {
            this.#tryRecoverDisjointTimelineBuffer(mainEl, "pbp-scenario-a-start");
          }
        } else {
          this.logger.warn("Engine", "PbP Scenario A compatible clean source rejected or unavailable", {
            recoveryId: recovery.id,
            contextId: recovery.mainContextId,
            sidePlayerId: recovery.sidePlayerId,
            mainPlayerId: recovery.mainPlayerId,
            sideContainerArea: side.containerArea ?? null,
            reason: "no-verified-clean-source",
            recoveryAction: "side-preserved-awaiting-clean-source"
          });
          this.#setScenarioAPhase(recovery, "recovery-failed-side-preserved", { reason: "no-verified-clean-source" });
          this.#syncWatchdogStatus();
        }
        return recovery;
      }
      if (existing.mainPlayerId !== mainEntry.id) {
        this.#setScenarioAPhase(existing, "recovery-failed-side-preserved", { reason: "main-player-replaced" });
        return existing;
      }
      if (mainEntry.userPaused) {
        this.#setScenarioAPhase(existing, "recovery-failed-side-preserved", { reason: "main-player-user-paused" });
        return existing;
      }
      if (existing.phase === "recovery-failed-side-preserved" && hasCleanSource) {
        existing.startedAt = now;
        existing.baselineTime = Number.isFinite(Number(mainEl?.currentTime)) ? Number(mainEl.currentTime) : null;
        existing.baselineFrames = this.#getDecodedFrameCount(mainEl);
        existing.baselineBufferAhead = this.#readBufferAheadForVideo(mainEl);
        existing.progressWindowStartAt = 0;
        existing.progressLastTime = null;
        existing.progressLastFrames = null;
        existing.progressSampleCount = 0;
        existing.playRetryRequested = false;
        existing.playRetryCount = 0;
        existing.lastBufferHealthy = false;
        this.logger.info("Engine", "PbP Scenario A compatible clean source available", {
          recoveryId: existing.id,
          contextId: existing.mainContextId,
          profileId: cleanHandoff.profileId || null
        });
        this.#setScenarioAPhase(existing, "recovering-main", { source: "late-verified-clean-handoff" });
        if (mainEl) {
          this.#tryRecoverDisjointTimelineBuffer(mainEl, "pbp-scenario-a-late-source");
        }
        return existing;
      }
      if (existing.phase === "recovering-main" && mainEl && !mainEntry.userPaused) {
        this.#tryRecoverDisjointTimelineBuffer(mainEl, "pbp-scenario-a-monitor");
        const curBuf = this.#readBufferAheadForVideo(mainEl);
        const bufNowHealthy = curBuf === null ? Number(mainEl.readyState || 0) >= 3 : curBuf >= PBP_SCENARIO_A_MIN_BUFFER_SECONDS;
        if (bufNowHealthy && !existing.lastBufferHealthy && (existing.playRetryCount || 0) < 2) {
          existing.playRetryRequested = false;
        }
        existing.lastBufferHealthy = bufNowHealthy;
        if (mainEl.paused && !existing.playRetryRequested && (existing.playRetryCount || 0) < 2) {
          existing.playRetryRequested = true;
          existing.playRetryCount = (existing.playRetryCount || 0) + 1;
          this.#requestVideoPlay(mainEl, "pbp-scenario-a-recovery", { allowPaused: true });
        }
      }
      if (existing.phase === "recovering-main" && now - existing.startedAt >= PBP_SCENARIO_A_TIMEOUT_MS) {
        this.#setScenarioAPhase(existing, "recovery-failed-side-preserved", { reason: "recovery-timeout" });
      }
      return existing;
    }
    #tryCompleteScenarioARecovery({ mainEntry, mainEl, mainHasAd, side, sideEl }) {
      const recovery = this.pbpScenarioARecovery;
      if (!recovery || recovery.epoch !== this.channelEpoch || recovery.channel !== this.currentChannel) return false;
      if (recovery.sidePlayerId !== side.id) return false;
      if (recovery.phase === "layout-restored") return true;
      if (recovery.mainPlayerId !== mainEntry?.id || !mainEl || mainEl.isConnected === false) {
        this.#setScenarioAPhase(recovery, "recovery-failed-side-preserved", { reason: "main-player-replaced" });
        return mainEntry?.id && mainEl && mainEl.isConnected !== false && !mainEntry.userPaused ? "replaced" : false;
      }
      if (mainEntry.userPaused) {
        this.#setScenarioAPhase(recovery, "recovery-failed-side-preserved", { reason: "main-player-user-paused" });
        return false;
      }
      if (mainHasAd) {
        if (Date.now() - recovery.startedAt >= PBP_SCENARIO_A_TIMEOUT_MS) {
          this.#setScenarioAPhase(recovery, "recovery-failed-side-preserved", { reason: "main-ad-still-active" });
        }
        return false;
      }
      const now = Date.now();
      if (this.#tryRecoverDisjointTimelineBuffer(mainEl, "pbp-scenario-a-post-ad")) {
        const resyncedTime = Number(mainEl.currentTime);
        recovery.baselineTime = Number.isFinite(resyncedTime) ? resyncedTime : null;
        recovery.baselineFrames = this.#getDecodedFrameCount(mainEl);
        recovery.progressWindowStartAt = 0;
        recovery.progressLastTime = recovery.baselineTime;
        recovery.progressLastFrames = recovery.baselineFrames;
        recovery.progressSampleCount = 0;
        if (mainEl.paused && !recovery.playRetryRequested && (recovery.playRetryCount || 0) < 2) {
          recovery.playRetryRequested = true;
          recovery.playRetryCount = (recovery.playRetryCount || 0) + 1;
          this.#requestVideoPlay(mainEl, "pbp-scenario-a-post-resync", { allowPaused: true });
        }
        return false;
      }
      const currentTime = Number(mainEl.currentTime);
      const currentFrames = this.#getDecodedFrameCount(mainEl);
      const bufferAhead = this.#readBufferAheadForVideo(mainEl);
      const readyState = Number(mainEl.readyState || 0);
      const bufferHealthy = bufferAhead === null ? readyState >= 3 : bufferAhead >= PBP_SCENARIO_A_MIN_BUFFER_SECONDS;
      if (bufferHealthy && !recovery.lastBufferHealthy && (recovery.playRetryCount || 0) < 2) {
        recovery.playRetryRequested = false;
      }
      recovery.lastBufferHealthy = bufferHealthy;
      const baseHealthy = !mainEl.paused && !mainEl.error && readyState >= 2 && bufferHealthy && Number.isFinite(currentTime);
      if (!baseHealthy) {
        if (mainEl.paused && !recovery.playRetryRequested && (recovery.playRetryCount || 0) < 2) {
          recovery.playRetryRequested = true;
          recovery.playRetryCount = (recovery.playRetryCount || 0) + 1;
          this.#requestVideoPlay(mainEl, "pbp-scenario-a-post-ad-resume", { allowPaused: true });
        }
        recovery.progressWindowStartAt = 0;
        recovery.progressSampleCount = 0;
        if (now - recovery.startedAt >= PBP_SCENARIO_A_TIMEOUT_MS) {
          this.#setScenarioAPhase(recovery, "recovery-failed-side-preserved", {
            reason: "no-confirmed-main-progress",
            currentTime: Number.isFinite(currentTime) ? Number(currentTime.toFixed(3)) : null,
            bufferAheadSeconds: bufferAhead === null ? null : Number(bufferAhead.toFixed(3)),
            readyState
          });
        }
        return false;
      }
      if (recovery.progressLastTime !== null) {
        const step = currentTime - recovery.progressLastTime;
        if (step < 0 || step > 2.5) {
          recovery.baselineTime = currentTime;
          recovery.baselineFrames = currentFrames;
          recovery.progressWindowStartAt = 0;
          recovery.progressLastTime = currentTime;
          recovery.progressLastFrames = currentFrames;
          recovery.progressSampleCount = 0;
          return false;
        }
      }
      const timeAdvancedFromBaseline = recovery.baselineTime !== null && currentTime > recovery.baselineTime + 0.05;
      const framesAvailable = currentFrames !== null && recovery.baselineFrames !== null;
      const framesAdvancedFromBaseline = framesAvailable ? currentFrames > recovery.baselineFrames : true;
      const stepAdvanced = recovery.progressLastTime === null ? timeAdvancedFromBaseline : currentTime > recovery.progressLastTime + 0.02;
      if (recovery.phase === "recovery-failed-side-preserved" && timeAdvancedFromBaseline && framesAdvancedFromBaseline) {
        recovery.startedAt = now;
        this.#setScenarioAPhase(recovery, "recovering-main", { source: "post-ad-main-progress" });
      }
      if (timeAdvancedFromBaseline && framesAdvancedFromBaseline && stepAdvanced) {
        if (recovery.progressWindowStartAt === 0) {
          recovery.progressWindowStartAt = now;
          recovery.progressSampleCount = 1;
        } else {
          recovery.progressSampleCount += 1;
        }
        recovery.progressLastTime = currentTime;
        recovery.progressLastFrames = currentFrames;
      } else {
        recovery.progressLastTime = currentTime;
        recovery.progressLastFrames = currentFrames;
      }
      const windowElapsedMs = recovery.progressWindowStartAt > 0 ? now - recovery.progressWindowStartAt : 0;
      const totalAdvance = recovery.baselineTime !== null ? currentTime - recovery.baselineTime : 0;
      const sustainedProgressProven = recovery.progressSampleCount >= PBP_SCENARIO_A_MIN_SAMPLES && windowElapsedMs >= PBP_SCENARIO_A_STABLE_WINDOW_MS && totalAdvance >= PBP_SCENARIO_A_MIN_PROGRESS_SECONDS && framesAdvancedFromBaseline;
      if (!sustainedProgressProven) {
        if (now - recovery.startedAt >= PBP_SCENARIO_A_TIMEOUT_MS) {
          this.#setScenarioAPhase(recovery, "recovery-failed-side-preserved", {
            reason: "no-confirmed-main-progress",
            progressSampleCount: recovery.progressSampleCount,
            windowElapsedMs,
            totalAdvance: Number(totalAdvance.toFixed(3)),
            bufferAheadSeconds: bufferAhead === null ? null : Number(bufferAhead.toFixed(3)),
            readyState
          });
        }
        return false;
      }
      recovery.restoredAt = now;
      this.#setScenarioAPhase(recovery, "progress-confirmed", {
        currentTime: Number(currentTime.toFixed(3)),
        decodedFrames: currentFrames,
        bufferAheadSeconds: bufferAhead === null ? null : Number(bufferAhead.toFixed(3)),
        readyState,
        progressSampleCount: recovery.progressSampleCount,
        windowElapsedMs
      });
      this.#setScenarioAPhase(recovery, "main-restored", {
        elapsedMs: Math.max(0, now - recovery.startedAt)
      });
      this.#suppressPbpSide(sideEl, side.containerElement, "scenario-A-recovered-side-deactivated");
      this.#setScenarioAPhase(recovery, "side-deactivated", {
        collapsed: Boolean(side.containerElement?.getAttribute?.("data-ta-pbp-collapsed") === "1"),
        muted: Boolean(sideEl?.muted)
      });
      this.#setScenarioAPhase(recovery, "layout-restored", {
        mainHealthy: true,
        pbpCollapsedCount: this.pbpCollapsedContainers.size
      });
      this.#releaseRecoveryOwner(mainEl, "pbp-scenario-a");
      this.#confirmAdBreakSuppressed(this.activeAdBreakKey || this.lastProcessedAdBreakKey, {
        reason: "pbp-scenario-a-main-playback-confirmed",
        windowElapsedMs,
        totalAdvance: Number(totalAdvance.toFixed(3))
      });
      return true;
    }
    #suppressPbpSide(sideEl, container, reason) {
      if (sideEl && !this.pbpMutedState.has(sideEl)) {
        this.pbpMutedState.set(sideEl, { origMuted: Boolean(sideEl.muted), origPaused: Boolean(sideEl.paused), reason });
        this.pbpMutedVideos.add(sideEl);
        try {
          sideEl.muted = true;
          if (sideEl.dataset) sideEl.dataset.taPbpMuted = "1";
          if (!sideEl.paused && typeof sideEl.pause === "function") {
            if (sideEl.dataset) sideEl.dataset.taPbpPaused = "1";
            sideEl.pause();
          }
        } catch {
        }
      }
      if (container && !this.pbpCollapsedState.has(container)) {
        this.pbpCollapsedState.set(container, { reason });
        this.pbpCollapsedContainers.add(container);
        try {
          container.setAttribute?.("data-ta-pbp-collapsed", "1");
        } catch {
        }
      }
    }
    #pruneStaleInactiveContexts() {
      const now = Date.now();
      const staleIds = [];
      for (const ctx of this.mediaContexts.getAllContexts?.() || []) {
        if (ctx.workerIds.size === 0 && ctx.playerIds.size === 0 && !ctx.adState?.isAdActive && !ctx.adState?.primaryAdActive && now - Number(ctx.lastActivityAt || ctx.updatedAt || 0) >= STALE_CONTEXT_PRUNE_MS) {
          staleIds.push(ctx.id);
        }
      }
      for (const id of staleIds) {
        this.mediaContexts.invalidateContext(id, "stale-inactive-context");
      }
      return staleIds.length;
    }
    /**
     * Reconciles Twitch Picture-by-Picture dual-player scenarios conservatively:
     * - Scenario A (ad in main, live stream in pbp-side): NEVER mute/pause/collapse pbp-side.
     * - Scenario B (main healthy & live, explicit ad in pbp-side): reversibly mute, pause & collapse ad pbp-side.
     * - Scenario C (main healthy & live, duplicate pbp-side playing same stream): reversibly mute, pause & collapse duplicate pbp-side.
     * - Scenario D (ad break ended, stale pbp-side wrapper remains): reversibly collapse residual pbp-side to restore layout.
     * Never touches document.pictureInPictureElement or the sole working video element.
     */
    reconcilePictureByPicturePlayers() {
      if (this.destroyed || typeof document === "undefined") return "none";
      this.#pruneStaleInactiveContexts();
      this.playerRegistry.scan();
      const players = this.playerRegistry.getPlayers().filter((entry) => entry?.element?.isConnected !== false);
      const sidePlayers = players.filter((entry) => entry.classification === "pbp-side");
      for (const mutedEl of [...this.pbpMutedVideos]) {
        if (mutedEl?.isConnected === false) this.#restorePbpMutedVideo(mutedEl);
      }
      for (const collapsedContainer of [...this.pbpCollapsedContainers]) {
        if (collapsedContainer?.isConnected === false) this.#restorePbpCollapsedContainer(collapsedContainer);
      }
      if (this.pbpScenarioARecovery && this.pbpScenarioARecovery.epoch === this.channelEpoch && !sidePlayers.some((s) => s.id === this.pbpScenarioARecovery.sidePlayerId)) {
        const prevMainEl = this.playerRegistry.getPlayer(this.pbpScenarioARecovery.mainPlayerId)?.element;
        this.#releaseRecoveryOwner(prevMainEl, "pbp-scenario-a");
        this.pbpScenarioARecovery = null;
        if (this.status.pbpScenarioARecoveryPhase !== "idle") {
          this.#updateStatus({ pbpScenarioARecoveryPhase: "idle" });
        }
      }
      if (sidePlayers.length === 0) {
        this.#restorePbpMutedVideos();
        return "none";
      }
      const mainCandidates = players.filter(
        (entry) => entry.classification === "main" || entry.classification !== "pbp-side" && entry.classification !== "ad" && entry.classification !== "preview"
      );
      const mainEntry = mainCandidates.sort((a, b) => {
        const aMain = a.classification === "main" ? 1 : 0;
        const bMain = b.classification === "main" ? 1 : 0;
        if (aMain !== bMain) return bMain - aMain;
        try {
          const ar = a.containerElement?.getBoundingClientRect?.() || a.element?.getBoundingClientRect?.();
          const br = b.containerElement?.getBoundingClientRect?.() || b.element?.getBoundingClientRect?.();
          return Number(br?.width || 0) * Number(br?.height || 0) - Number(ar?.width || 0) * Number(ar?.height || 0);
        } catch {
          return 0;
        }
      })[0] || null;
      const mainCtx = mainEntry?.contextId ? this.mediaContexts.getContext(mainEntry.contextId) : null;
      const mainInActiveCleanHandoff = Boolean(
        mainCtx && !mainCtx.adState?.isAdActive && mainCtx.adState?.activeStage === "stage-2-clean-master" && this.#getVerifiedHandoff(mainCtx.id)?.deliveryConfirmed === true
      );
      const mainHasAd = Boolean(
        mainCtx && (mainCtx.adState?.isAdActive || mainCtx.adState?.primaryAdActive && !mainInActiveCleanHandoff) || this.#containerHasExplicitAdOverlay(mainEntry?.containerElement)
      );
      const mainEl = mainEntry?.element || null;
      const mainHealthyAndPlaying = Boolean(
        mainEl && !mainHasAd && !mainEl.paused && !mainEl.error && Number(mainEl.readyState || 0) >= 2 && Number(mainEl.currentTime || 0) >= 0
      );
      const isAmbiguousMain = mainCandidates.length > 1 && !mainCandidates.some((e) => e.classification === "main") && (() => {
        try {
          const a = mainCandidates[0].containerElement?.getBoundingClientRect?.() || mainCandidates[0].element?.getBoundingClientRect?.();
          const b = mainCandidates[1].containerElement?.getBoundingClientRect?.() || mainCandidates[1].element?.getBoundingClientRect?.();
          const areaA = Number(a?.width || 0) * Number(a?.height || 0);
          const areaB = Number(b?.width || 0) * Number(b?.height || 0);
          return areaA > 0 && areaB > 0 && areaA < areaB * 3;
        } catch {
          return true;
        }
      })();
      if (isAmbiguousMain) {
        for (const side of sidePlayers) {
          this.#restorePbpMutedVideo(side.element);
          this.#restorePbpCollapsedContainer(side.containerElement);
        }
        return "none";
      }
      let scenario = "none";
      for (const side of sidePlayers) {
        const sideEl = side.element;
        if (!sideEl) continue;
        let isNativePip = false;
        try {
          isNativePip = Boolean(document.pictureInPictureElement && document.pictureInPictureElement === sideEl);
        } catch {
          isNativePip = false;
        }
        if (isNativePip) {
          this.#restorePbpMutedVideo(sideEl);
          this.#restorePbpCollapsedContainer(side.containerElement);
          continue;
        }
        const sideCtx = side.contextId ? this.mediaContexts.getContext(side.contextId) : null;
        const sideHasAd = Boolean(
          sideCtx && (sideCtx.adState?.isAdActive || sideCtx.adState?.primaryAdActive) || this.#containerHasExplicitAdOverlay(side.containerElement)
        );
        const suppressedByUs = this.pbpMutedState.has(sideEl);
        const sideHasLiveStream = Boolean(
          sideEl.isConnected !== false && !sideEl.error && (!sideEl.paused || suppressedByUs) && Number(sideEl.readyState || 0) >= 2 && !sideHasAd
        );
        if (mainHasAd && sideHasLiveStream) {
          scenario = "scenario-A-stream-in-side";
          this.#restorePbpMutedVideo(sideEl);
          this.#restorePbpCollapsedContainer(side.containerElement);
          this.#startOrUpdateScenarioARecovery({ mainEntry, mainEl, mainCtx, side, sideEl });
          continue;
        }
        if (!sideHasLiveStream && this.pbpScenarioARecovery && this.pbpScenarioARecovery.epoch === this.channelEpoch && this.pbpScenarioARecovery.sidePlayerId === side.id && this.pbpScenarioARecovery.phase !== "layout-restored") {
          const prevMainEl = this.playerRegistry.getPlayer(this.pbpScenarioARecovery.mainPlayerId)?.element || mainEl;
          this.#releaseRecoveryOwner(prevMainEl, "pbp-scenario-a");
          this.pbpScenarioARecovery = null;
          this.#updateStatus({ pbpScenarioARecoveryPhase: "idle" });
        }
        if (this.pbpScenarioARecovery && this.pbpScenarioARecovery.epoch === this.channelEpoch && this.pbpScenarioARecovery.channel === this.currentChannel && this.pbpScenarioARecovery.sidePlayerId === side.id && this.pbpScenarioARecovery.phase === "layout-restored" && this.pbpScenarioARecovery.restoredAt > 0 && Date.now() - this.pbpScenarioARecovery.restoredAt <= PBP_SCENARIO_A_POST_RESTORE_WATCH_MS) {
          const mainRegressed = !mainEl || mainEl.isConnected === false || !mainEntry?.userPaused && (mainHasAd || mainEl.error || mainEl.paused || Number(mainEl.readyState || 0) < 2);
          const sideStillHealthy = Boolean(sideEl && sideEl.isConnected !== false && !sideEl.error && Number(sideEl.readyState || 0) >= 2 && !sideHasAd);
          if (mainRegressed && sideStillHealthy) {
            this.#restorePbpMutedVideo(sideEl);
            this.#restorePbpCollapsedContainer(side.containerElement);
            this.pbpScenarioARecovery.progressWindowStartAt = 0;
            this.pbpScenarioARecovery.progressSampleCount = 0;
            this.pbpScenarioARecovery.startedAt = Date.now();
            this.#setScenarioAPhase(this.pbpScenarioARecovery, "recovery-failed-side-preserved", {
              reason: "main-regressed-after-restore"
            });
            scenario = "scenario-A-stream-in-side";
            continue;
          }
        }
        if (this.pbpScenarioARecovery && this.pbpScenarioARecovery.epoch === this.channelEpoch && this.pbpScenarioARecovery.channel === this.currentChannel && this.pbpScenarioARecovery.sidePlayerId === side.id && this.pbpScenarioARecovery.phase !== "layout-restored") {
          const completed = this.#tryCompleteScenarioARecovery({ mainEntry, mainEl, mainHasAd, side, sideEl });
          if (completed === true) {
            scenario = "scenario-A-layout-restored";
          } else if (completed === "replaced") {
            const prevMainEl = this.playerRegistry.getPlayer(this.pbpScenarioARecovery.mainPlayerId)?.element;
            this.#releaseRecoveryOwner(prevMainEl, "pbp-scenario-a");
            this.pbpScenarioARecovery = null;
            this.#startOrUpdateScenarioARecovery({ mainEntry, mainEl, mainCtx, side, sideEl });
            scenario = "scenario-A-stream-in-side";
            this.#restorePbpMutedVideo(sideEl);
            this.#restorePbpCollapsedContainer(side.containerElement);
          } else {
            scenario = "scenario-A-stream-in-side";
            this.#restorePbpMutedVideo(sideEl);
            this.#restorePbpCollapsedContainer(side.containerElement);
          }
          continue;
        }
        if (mainHealthyAndPlaying && sideHasAd) {
          scenario = "scenario-B-ad-in-side";
          this.#suppressPbpSide(sideEl, side.containerElement, scenario);
          continue;
        }
        if (mainHealthyAndPlaying && !sideHasAd && !sideEl.paused && Number(sideEl.readyState || 0) >= 2) {
          scenario = "scenario-C-duplicate-stream";
          this.#suppressPbpSide(sideEl, side.containerElement, scenario);
          continue;
        }
        if (mainHealthyAndPlaying && !sideHasAd && (!this.status.isAdActive || mainInActiveCleanHandoff) && (sideEl.paused || this.pbpCollapsedState.has(side.containerElement))) {
          scenario = "scenario-D-residual-side-cleaned";
          this.#suppressPbpSide(sideEl, side.containerElement, scenario);
          continue;
        }
        this.#restorePbpMutedVideo(sideEl);
        this.#restorePbpCollapsedContainer(side.containerElement);
      }
      const mutedCount = this.pbpMutedVideos.size;
      const collapsedCount = this.pbpCollapsedContainers.size;
      if (scenario !== this.lastPbpScenario || mutedCount !== this.status.pbpMutedCount || collapsedCount !== this.status.pbpCollapsedCount) {
        const prevScenario = this.lastPbpScenario;
        this.lastPbpScenario = scenario;
        this.logger.info("Engine", "Picture-by-Picture state transition", {
          from: prevScenario,
          to: scenario,
          mainPlayerId: mainEntry?.id || null,
          sidePlayerIds: sidePlayers.map((s) => s.id),
          mainHealthyAndPlaying,
          pbpMutedCount: mutedCount,
          pbpCollapsedCount: collapsedCount
        });
        this.#updateStatus({ pbpScenario: scenario, pbpMutedCount: mutedCount, pbpCollapsedCount: collapsedCount });
      }
      return scenario;
    }
    #bumpNetworkStats(deltas) {
      if (this.destroyed) return;
      const nextStats = { ...this.status.networkStats };
      for (const [k, v] of Object.entries(deltas)) {
        nextStats[k] = Math.max(0, (nextStats[k] ?? 0) + v);
      }
      this.status = {
        ...this.status,
        networkStats: nextStats
      };
    }
    recordHookEvent(eventName) {
      if (this.destroyed || !eventName || !Object.prototype.hasOwnProperty.call(this.status.hookDiagnostics, eventName)) {
        return;
      }
      const current = this.status.hookDiagnostics[eventName] ?? 0;
      if (current >= 1e6) return;
      this.status = {
        ...this.status,
        hookDiagnostics: {
          ...this.status.hookDiagnostics,
          [eventName]: current + 1
        }
      };
    }
    registerWorkerContext(workerId, { channel = null, epoch = this.channelEpoch } = {}) {
      if (!workerId) return null;
      const workerRec = this.workerRegistry.register({ id: workerId, channelEpoch: epoch });
      if (!workerRec) return null;
      if (!workerRec.meta) {
        workerRec.meta = {
          workerId,
          channel: null,
          epoch,
          hasMaster: false,
          mediaCount: 0,
          inFlightCount: 0,
          lastSeenAt: Date.now()
        };
      }
      const resolvedChannel = channel || workerRec.meta.channel || null;
      workerRec.meta.channel = resolvedChannel;
      workerRec.meta.epoch = epoch;
      workerRec.meta.lastSeenAt = Date.now();
      if (!workerRec.contextId) {
        const mCtx = this.mediaContexts.createContext({
          channel: resolvedChannel,
          channelEpoch: epoch,
          workerId
        });
        if (mCtx) {
          this.workerRegistry.bindContext(workerId, mCtx.id, epoch);
        }
      } else if (resolvedChannel) {
        this.mediaContexts.setChannel(workerRec.contextId, resolvedChannel, epoch);
      }
      return workerRec.meta;
    }
    getWorkerContext(workerId) {
      if (!workerId) return null;
      const workerRec = this.workerRegistry.getWorker(workerId);
      return workerRec?.meta || null;
    }
    markWorkerMaster(workerId, channel = null) {
      if (!workerId) return null;
      const workerRec = this.workerRegistry.getWorker(workerId);
      if (!workerRec?.meta) return null;
      workerRec.meta.hasMaster = true;
      if (channel) {
        workerRec.meta.channel = channel;
        this.mediaContexts.setChannel(workerRec.contextId, channel, workerRec.channelEpoch);
      }
      workerRec.meta.lastSeenAt = Date.now();
      this.workerRegistry.markActive(workerId);
      if (workerRec.contextId) {
        this.mediaContexts.transitionState(workerRec.contextId, "source-mapped", "worker-master");
      }
      return workerRec.meta;
    }
    markWorkerMedia(workerId) {
      if (!workerId) return null;
      const workerRec = this.workerRegistry.getWorker(workerId);
      if (!workerRec?.meta) return null;
      workerRec.meta.mediaCount += 1;
      workerRec.meta.lastSeenAt = Date.now();
      this.workerRegistry.markActive(workerId);
      if (workerRec.contextId) {
        this.mediaContexts.touch(workerRec.contextId);
      }
      return workerRec.meta;
    }
    beginWorkerRequest(workerId) {
      if (!workerId) return;
      const workerRec = this.workerRegistry.getWorker(workerId);
      if (workerRec?.meta) {
        workerRec.meta.inFlightCount = (workerRec.meta.inFlightCount || 0) + 1;
        workerRec.meta.lastSeenAt = Date.now();
      }
      this.workerRegistry.markActive(workerId);
    }
    endWorkerRequest(workerId) {
      if (!workerId) return;
      const workerRec = this.workerRegistry.getWorker(workerId);
      if (workerRec?.meta && (workerRec.meta.inFlightCount || 0) > 0) {
        workerRec.meta.inFlightCount -= 1;
        workerRec.meta.lastSeenAt = Date.now();
      }
    }
    unregisterWorkerContext(workerId) {
      if (!workerId) return false;
      const workerRec = this.workerRegistry.getWorker(workerId);
      if (!workerRec) return false;
      if (workerRec.contextId) {
        this.#clearPostAdStabilityMonitor(workerRec.contextId);
        this.acquisitionManager.invalidateContext(workerRec.contextId);
        this.recoveryManager.invalidateContext(workerRec.contextId);
        this.recoveryTokens.delete(workerRec.contextId);
        this.mediaContexts.unbindWorker(workerRec.contextId, workerId);
        this.verifiedCleanMediaHandoffsByContext.delete(workerRec.contextId);
        this.cleanMediaPreparationsByContext.delete(workerRec.contextId);
        this.qualityRestoreByContext.delete(workerRec.contextId);
        const ctxRecoveryTimer = this.postAdRecoveryTimersByContext.get(workerRec.contextId);
        if (ctxRecoveryTimer || this.postAdRecoveryMetaByContext.has(workerRec.contextId)) {
          this.#stopPostAdRecovery("cancelled", {}, workerRec.contextId);
        }
        this.postAdRecoveryGenerationByContext.delete(workerRec.contextId);
        const mCtx = this.mediaContexts.getContext(workerRec.contextId);
        if (mCtx && mCtx.workerIds.size === 0) {
          for (const playerId of [...mCtx.playerIds || []]) {
            this.playerRegistry.bindContext(playerId, null);
            this.mediaContexts.unbindPlayer(workerRec.contextId, playerId);
          }
          this.mediaContexts.invalidateContext(workerRec.contextId, "worker-unregistered");
        }
      }
      return this.workerRegistry.teardownWorker(workerId, "worker-unregistered");
    }
    get workerContexts() {
      const view = /* @__PURE__ */ new Map();
      for (const workerId of this.workerRegistry.ids?.() || []) {
        const rec = this.workerRegistry.getWorker(workerId);
        if (rec?.meta) view.set(workerId, rec.meta);
      }
      return view;
    }
    getActiveWorkerContextCount() {
      return this.workerRegistry.size;
    }
    getStatus() {
      const watchdogSafeMode = this.recoveryManager.getGlobalWatchdogSummary(this.channelEpoch);
      return {
        ...this.status,
        ...watchdogSafeMode,
        watchdogSafeMode,
        channelMasterAcquired: this.channelMasterAcquired,
        channelTimelineEstablished: this.channelTimelineEstablished,
        activeWorkerContexts: this.workerRegistry.size,
        hasMultipleWorkers: this.workerRegistry.size > 1,
        hookDiagnostics: { ...this.status.hookDiagnostics },
        networkStats: { ...this.status.networkStats },
        architecture: {
          globalState: this.globalState.state,
          mediaContexts: this.mediaContexts.getDiagnostics(),
          workers: this.workerRegistry.getDiagnostics(),
          players: this.playerRegistry.getDiagnostics(),
          acquisition: this.acquisitionManager.getDiagnostics(),
          playback: this.playbackManager.getDiagnostics(),
          recovery: this.recoveryManager.getDiagnostics()
        }
      };
    }
    subscribeStatus(listener) {
      if (this.destroyed) return () => {
      };
      this.statusListeners.add(listener);
      return () => this.statusListeners.delete(listener);
    }
    #updateStatus(patch) {
      if (this.destroyed) return;
      const prevAdActive = this.status.isAdActive;
      const nextStatus = { ...this.status, ...patch };
      const summary = this.mediaContexts.getActiveAdSummary(this.channelEpoch);
      let activeAdContextsCount = 0;
      let unresolvedAdContextsCount = 0;
      let secondaryAdStage = summary?.activeStage || null;
      for (const ctx of this.mediaContexts.getAllContexts?.() || []) {
        if (ctx.channelEpoch !== this.channelEpoch) continue;
        if (ctx.adState?.primaryAdActive || ctx.adState?.isAdActive) {
          activeAdContextsCount += 1;
          if (ctx.adState?.isAdActive) {
            unresolvedAdContextsCount += 1;
            if (ctx.adState?.activeStage && ctx.adState.activeStage !== "idle") {
              secondaryAdStage = ctx.adState.activeStage;
            }
          }
        }
      }
      nextStatus.activeAdContextsCount = activeAdContextsCount;
      nextStatus.secondaryAdActive = activeAdContextsCount > 1 && unresolvedAdContextsCount > 0 || unresolvedAdContextsCount > 0 && !nextStatus.isAdActive;
      nextStatus.secondaryAdStage = nextStatus.secondaryAdActive ? secondaryAdStage || "passthrough" : null;
      if (nextStatus.recoveryState === "pending" || nextStatus.pbpScenarioARecoveryPhase === "recovering-main") {
        nextStatus.adBreakLifecycleState = "recovering";
      } else if (nextStatus.adSuppressionOutcome === "failed" || nextStatus.adSuppressionOutcome === "refuted") {
        nextStatus.adBreakLifecycleState = nextStatus.isAdActive ? "failed-confirmed-ad" : "idle";
      } else if (nextStatus.adSuppressionOutcome === "confirmed") {
        nextStatus.adBreakLifecycleState = "confirmed-blocked";
      } else if (nextStatus.adSuppressionOutcome === "pending" || nextStatus.adSuppressionOutcome === "unconfirmed") {
        nextStatus.adBreakLifecycleState = "unconfirmed";
      } else if (nextStatus.isAdActive || nextStatus.secondaryAdActive) {
        nextStatus.adBreakLifecycleState = nextStatus.activeStage === "stage-1-proxy" || nextStatus.activeStage === "stage-2-clean-master" || nextStatus.activeStage === "stage-3-strict" || nextStatus.activeStage === "ad-blocking-gap" ? "blocking" : "detected";
      } else {
        nextStatus.adBreakLifecycleState = "idle";
      }
      this.status = nextStatus;
      if (prevAdActive !== this.status.isAdActive) {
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
      if (this.destroyed || !nextChannel || nextChannel === this.currentChannel) return;
      const previousChannel = this.currentChannel;
      const hadPrevious = previousChannel !== null;
      this.currentChannel = nextChannel;
      if (!hadPrevious) {
        this.#updateStatus({ lastChannel: nextChannel });
        return;
      }
      this.channelEpoch += 1;
      this.primarySequenceWatermarks.clear();
      for (const monitor of [...this.postAdStabilityMonitors.values()]) {
        this.#clearPostAdStabilityMonitor(monitor.contextId);
      }
      if (previousChannel) this.mediaContexts.invalidateByChannel(previousChannel, { reason: "channel-epoch-advanced" });
      this.mediaCapabilityGeneration += 1;
      this.mediaCapabilityCache.clear();
      this.mediaCapabilityInFlight.clear();
      try {
        const abortErr = new Error("Channel switched");
        abortErr.name = "AbortError";
        this.channelAbortController.abort(abortErr);
      } catch {
      }
      this.channelAbortController = new AbortController();
      this.channelMasterAcquired = false;
      this.channelTimelineEstablished = false;
      this.channelSwitchAwaitingLiveMedia = true;
      this.establishedMasterAcquisitionId = null;
      this.contaminatedAcquisitionId = null;
      this.contaminatedProfileCooldowns.clear();
      this.incompatibleRenditionProfiles.clear();
      this.lastCleanMasterReacquireAt = 0;
      this.lastCleanMasterReacquireAtByContext.clear();
      this.pendingVerifiedCleanMaster = null;
      this.verifiedCleanMediaHandoff = null;
      this.cleanMediaPreparationInFlight = null;
      this.disjointResyncAttemptedByKey.clear();
      this.handledDisjointGapSignatures.clear();
      this.ptsProbeCache.clear();
      this.mp4InitInfoCache.clear();
      this.verifiedPtsProfileCache.clear();
      this.lastDeliveredCleanHandoffAtByContext.clear();
      this.handoffProgressByContext.clear();
      this.recoveryManager.clear();
      this.#detachStallVideoListeners();
      this.stallPlayRejected = false;
      this.lastVideoWaitingAt = 0;
      this.lastUserGestureAt = 0;
      this.videoPauseOrigin = "unknown";
      this.lastUnchangedManifest = null;
      this.cleanLiveGeneration += 1;
      this.lastAdSignalAt = 0;
      this.adBreakStartedAt = 0;
      this.firstLiveDuringAdAt = 0;
      this.activeAdPlaylistUrl = null;
      this.activeAdRangeIds.clear();
      this.activeAdContext = null;
      this.activeAdBreakKey = null;
      this.activeAdBreakKnownRangeIds = /* @__PURE__ */ new Set();
      this.lastClearedAdBreak = null;
      this.lastProcessedAdBreakKey = null;
      this.lastProcessedAdBreakKeyByContext.clear();
      this.cleanHandoffConfirmBaselineByKey.clear();
      this.channelRenditionByUrl.clear();
      this.mediaUrlContexts.clear();
      this.mediaMasterContexts.clear();
      this.sourceQualityMeta = null;
      this.downgradedQualitySince = 0;
      this.lastQualityRestoreAttemptAt = 0;
      this.qualityRestoreAttemptsCount = 0;
      this.downgradePreferredQuality = null;
      this.qualityRestoreHandoff = null;
      this.pendingCleanMasterQualityRestore = null;
      this.qualityRestoreInFlight = false;
      this.qualityHandoffInFlight = false;
      this.stalledSince = 0;
      this.stallLastTime = null;
      this.stallLastFrames = null;
      this.stallRecoveryAttempts = 0;
      this.stallPauseSince = 0;
      this.lastNudgeAt = 0;
      this.lastEntryRecoveryAt = 0;
      this.channelSwitchedAt = Date.now();
      this.channelEntryRecovered = false;
      this.lastSafeFallbackWarn = { key: null, at: 0 };
      this.lastGapLogKey = null;
      this.#restorePbpMutedVideos();
      this.#clearHoldTimer();
      this.#stopPostAdRecovery("cancelled");
      this.#updateStatus({
        lastChannel: nextChannel,
        isAdActive: false,
        activeProfile: null,
        lastCleanMasterProfileId: null,
        bestAcquiredResolution: null,
        bestAcquiredLabel: null,
        isDowngradedQuality: false,
        decodedResolution: null,
        qualityRestoreState: "idle",
        lastMidRollCleanMediaReason: null,
        lastMidRollMismatchCounts: null,
        lastAdaptiveSwapDetail: null,
        activeStage: this.status.proxyStatus === "ok" ? "stage-1-proxy" : "idle"
      });
    }
    setPageChannel(channel) {
      const normalized = typeof channel === "string" && channel.trim() ? channel.trim().toLowerCase() : null;
      if (!normalized || normalized === this.currentChannel) return;
      if (this.currentChannel && this.currentChannel !== normalized) {
        this.retiredPageChannels.add(this.currentChannel);
        if (this.retiredPageChannels.size > 32) {
          const oldest = this.retiredPageChannels.values().next().value;
          if (oldest !== void 0) this.retiredPageChannels.delete(oldest);
        }
      }
      this.retiredPageChannels.delete(normalized);
      this.pageChannelAuthoritative = true;
      if (this.currentChannel === null) {
        this.currentChannel = normalized;
        this.#updateStatus({ lastChannel: normalized });
        return;
      }
      this.#handleChannelChange(normalized);
    }
    #getDecodedVideoHeight() {
      if (typeof document === "undefined") return 0;
      const video = this.#findPrimaryVideo();
      if (!video || Number(video.readyState || 0) < 1 || video.paused || video.error) return 0;
      return Number(video.videoHeight || 0);
    }
    #recordQualityRestoreHandoff(channel, epoch, contextId = null) {
      const video = this.#findPrimaryVideo(false, contextId);
      const handoff = {
        channel,
        epoch,
        contextId,
        startedAt: Date.now(),
        baselineTime: video ? Number(video.currentTime || 0) : null,
        stableSince: 0,
        stableTime: null,
        stableFrames: null
      };
      if (contextId) {
        const state = this.#getQualityRestoreState(contextId);
        state.handoffMeta = handoff;
        state.restoreState = "handed-off";
      } else {
        this.qualityRestoreHandoff = handoff;
      }
    }
    confirmQualityRestoration(contextId = null) {
      const contextState = contextId ? this.#getQualityRestoreState(contextId) : null;
      const sourceQualityMeta = contextState?.sourceQualityMeta || this.sourceQualityMeta;
      const handoffState = contextState?.handoffMeta || this.qualityRestoreHandoff;
      const restoreState = contextState?.restoreState || this.status.qualityRestoreState;
      const isDowngraded = contextId ? Boolean(contextState?.isDowngraded ?? this.status.isDowngradedQuality) : this.status.isDowngradedQuality;
      if (!isDowngraded || !sourceQualityMeta?.height) {
        return false;
      }
      const cfg = this.configStore.get();
      if (!cfg?.enabled || (contextId ? this.mediaContexts.getContext(contextId)?.adState?.isAdActive : this.status.isAdActive)) {
        return false;
      }
      const currentPref = String(cfg.preferredQuality || "chunked").toLowerCase();
      const preferredAtDowngrade = contextState?.preferredQuality || this.downgradePreferredQuality;
      if (preferredAtDowngrade && currentPref !== preferredAtDowngrade) {
        if (contextState) {
          contextState.isDowngraded = false;
          contextState.restoreState = "cancelled-user";
          contextState.candidate = null;
          contextState.handoffMeta = null;
          return false;
        }
        this.downgradedQualitySince = 0;
        this.qualityRestoreAttemptsCount = 0;
        this.downgradePreferredQuality = null;
        this.qualityRestoreHandoff = null;
        this.#updateStatus({
          isDowngradedQuality: false,
          preferredQuality: cfg.preferredQuality || "chunked",
          qualityRestoreState: "cancelled-user"
        });
        return false;
      }
      if (restoreState === "candidate-ready") {
        const p = contextState?.candidate || this.pendingVerifiedCleanMaster;
        if (!p || p.expiresAt <= Date.now()) {
          if (contextState) {
            contextState.candidate = null;
            contextState.restoreState = "waiting";
          } else {
            this.pendingVerifiedCleanMaster = null;
            this.#updateStatus({ qualityRestoreState: "waiting" });
          }
          return false;
        }
        return false;
      }
      if (restoreState !== "handed-off") {
        return false;
      }
      const handoff = handoffState;
      if (!handoff || handoff.epoch !== this.channelEpoch || handoff.channel !== this.currentChannel || contextId && handoff.contextId !== contextId) {
        if (contextState) {
          contextState.handoffMeta = null;
          contextState.restoreState = "waiting";
        } else {
          this.qualityRestoreHandoff = null;
          this.#updateStatus({ qualityRestoreState: "waiting" });
        }
        return false;
      }
      if (Date.now() - handoff.startedAt >= QUALITY_RESTORE_HANDOFF_TIMEOUT_MS) {
        if (contextState) {
          contextState.handoffMeta = null;
          contextState.restoreState = contextState.attempts >= QUALITY_RESTORE_MAX_ATTEMPTS ? "exhausted" : "waiting";
        } else {
          this.qualityRestoreHandoff = null;
          this.#updateStatus({
            qualityRestoreState: this.qualityRestoreAttemptsCount >= QUALITY_RESTORE_MAX_ATTEMPTS ? "exhausted" : "waiting"
          });
        }
        return false;
      }
      const video = this.#findPrimaryVideo(false, contextId);
      if (!video || Number(video.readyState || 0) < 1 || video.paused || video.error) {
        return false;
      }
      const decodedHeight = Number(video.videoHeight || 0);
      if (decodedHeight < sourceQualityMeta.height) {
        return false;
      }
      const curTime = Number(video.currentTime || 0);
      const decodedFrames = this.#getDecodedFrameCount(video);
      const progressedFromHandoff = handoff.baselineTime === null ? Number(video.readyState || 0) >= 3 : curTime > handoff.baselineTime;
      if (!progressedFromHandoff) {
        return false;
      }
      const now = Date.now();
      if (!handoff.stableSince || handoff.stableTime === null) {
        handoff.stableSince = now;
        handoff.stableTime = curTime;
        handoff.stableFrames = decodedFrames;
        return false;
      }
      const frameProgress = decodedFrames === null || handoff.stableFrames === null || decodedFrames > handoff.stableFrames;
      if (now - handoff.stableSince < QUALITY_RESTORE_STABILITY_MS || curTime - handoff.stableTime < 1 || !frameProgress) {
        if (curTime < handoff.stableTime || decodedFrames !== null && handoff.stableFrames !== null && decodedFrames < handoff.stableFrames) {
          handoff.stableSince = now;
          handoff.stableTime = curTime;
          handoff.stableFrames = decodedFrames;
        }
        return false;
      }
      const decodedRes = contextId ? this.#getDecodedVideoResolutionForContext(contextId) : this.#getDecodedVideoResolution();
      if (contextState) {
        contextState.isDowngraded = false;
        contextState.restoreState = "restored";
        contextState.handoffMeta = null;
        contextState.candidate = null;
        contextState.attempts = 0;
      } else {
        this.downgradedQualitySince = 0;
        this.qualityRestoreAttemptsCount = 0;
        this.downgradePreferredQuality = null;
        this.qualityRestoreHandoff = null;
        this.#updateStatus({
          isDowngradedQuality: false,
          decodedResolution: decodedRes,
          qualityRestoreState: "restored",
          qualityRestoredCount: this.status.qualityRestoredCount + 1
        });
      }
      this.logger.info("Stage2N", "Original quality confirmed by decoded video resolution and playback progress", {
        decodedResolution: decodedRes,
        currentTime: curTime,
        contextId,
        handoffDurationMs: Math.max(0, Date.now() - handoff.startedAt),
        stablePlaybackDurationMs: handoff.stableSince ? Math.max(0, Date.now() - handoff.stableSince) : 0
      });
      return true;
    }
    #getDecodedVideoResolution() {
      if (typeof document === "undefined") return null;
      const video = this.#findPrimaryVideo();
      if (!video || Number(video.readyState || 0) < 1) return null;
      const w = Number(video.videoWidth || 0);
      const h = Number(video.videoHeight || 0);
      if (w <= 0 || h <= 0) return null;
      return `${w}x${h}`;
    }
    #getDecodedVideoResolutionForContext(contextId) {
      const video = this.#findPrimaryVideo(false, contextId);
      if (!video || Number(video.readyState || 0) < 1) return null;
      const width = Number(video.videoWidth || 0);
      const height = Number(video.videoHeight || 0);
      return width > 0 && height > 0 ? `${width}x${height}` : null;
    }
    /**
     * Attempts to find a clean original-quality candidate after a temporary downgrade
     * (e.g. 1080p60 -> 360p -> 1080p60) without player restarts or infinite loops.
     * Transitions honestly: waiting -> pending -> candidate-ready (never directly restored).
     * Actual restoration ('restored') is confirmed ONLY after handoff AND decoded video resolution.
     */
    #getQualityRestoreState(contextId = null) {
      if (!contextId) return null;
      let state = this.qualityRestoreByContext.get(contextId);
      if (!state) {
        if (this.qualityRestoreByContext.size >= 32) {
          for (const [k] of this.qualityRestoreByContext) {
            const ctx = this.mediaContexts.getContext(k);
            if (!ctx || ctx.invalidated) this.qualityRestoreByContext.delete(k);
          }
        }
        const context = this.mediaContexts.getContext(contextId);
        state = {
          inFlight: false,
          attempts: 0,
          lastAttemptAt: 0,
          handoff: null,
          sourceQualityMeta: context?.sourceQualityMeta ? { ...context.sourceQualityMeta } : this.sourceQualityMeta ? { ...this.sourceQualityMeta } : null,
          downgradedSince: this.downgradedQualitySince || 0,
          preferredQuality: this.downgradePreferredQuality || null,
          restoreState: "waiting",
          handoffMeta: null,
          candidate: null,
          isDowngraded: Boolean(this.status.isDowngradedQuality)
        };
        this.qualityRestoreByContext.set(contextId, state);
      }
      return state;
    }
    async maybeRestoreOriginalQuality(channel, requestEpoch, cfg, signal, contextId = null) {
      if (this.recoveryManager.isSafeModeActive(this.#getWatchdogContextKey(contextId), this.channelEpoch)) {
        return false;
      }
      const ctxQualityState = this.#getQualityRestoreState(contextId);
      if (ctxQualityState ? ctxQualityState.inFlight : this.qualityRestoreInFlight) {
        return false;
      }
      if (contextId) {
        const mCtx = this.mediaContexts.getContext(contextId);
        if (!mCtx || mCtx.invalidated) return false;
        if (mCtx.adState?.isAdActive) return false;
      } else if (this.status.isAdActive) {
        return false;
      }
      const adActivityAtStart = contextId ? this.mediaContexts.getContext(contextId)?.adState?.lastAdSeenTs || 0 : this.lastAdSignalAt;
      const sourceQualityMeta = ctxQualityState?.sourceQualityMeta || this.sourceQualityMeta;
      const isDowngraded = ctxQualityState ? Boolean(ctxQualityState.isDowngraded ?? this.status.isDowngradedQuality) : this.status.isDowngradedQuality;
      if (!channel || !cfg?.enabled || !isDowngraded) {
        return false;
      }
      if (requestEpoch !== this.channelEpoch || signal?.aborted) {
        return false;
      }
      const currentPref = String(cfg.preferredQuality || "chunked").toLowerCase();
      const preferredAtDowngrade = ctxQualityState?.preferredQuality || this.downgradePreferredQuality;
      if (preferredAtDowngrade && currentPref !== preferredAtDowngrade) {
        this.downgradedQualitySince = 0;
        this.qualityRestoreAttemptsCount = 0;
        this.downgradePreferredQuality = null;
        this.qualityRestoreHandoff = null;
        this.#updateStatus({
          isDowngradedQuality: false,
          preferredQuality: cfg.preferredQuality || "chunked",
          qualityRestoreState: "cancelled-user"
        });
        return false;
      }
      if (!sourceQualityMeta || !sourceQualityMeta.height) {
        return false;
      }
      const now = Date.now();
      const restoreAttempts = ctxQualityState ? ctxQualityState.attempts : this.qualityRestoreAttemptsCount;
      const lastRestoreAttemptAt = ctxQualityState ? ctxQualityState.lastAttemptAt : this.lastQualityRestoreAttemptAt;
      if (restoreAttempts >= QUALITY_RESTORE_MAX_ATTEMPTS) {
        this.#updateStatus({ qualityRestoreState: "exhausted" });
        return false;
      }
      if (lastRestoreAttemptAt > 0 && now - lastRestoreAttemptAt < QUALITY_RESTORE_COOLDOWN_MS) {
        return false;
      }
      if (ctxQualityState) {
        ctxQualityState.inFlight = true;
        ctxQualityState.lastAttemptAt = now;
        ctxQualityState.attempts += 1;
      } else {
        this.qualityRestoreInFlight = true;
        this.lastQualityRestoreAttemptAt = now;
        this.qualityRestoreAttemptsCount += 1;
      }
      this.#updateStatus({
        qualityRestoreState: "pending",
        qualityRestoreAttemptsCount: this.status.qualityRestoreAttemptsCount + 1
      });
      try {
        const masterUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8`;
        const acquired = await this.tryAcquireCleanMaster(masterUrl, {
          signal,
          allowMidRollReacquire: true,
          commitState: false,
          contextId,
          workerId: contextId ? [...this.mediaContexts.getContext(contextId)?.workerIds || []][0] || null : null
        });
        const liveCfg = this.configStore.get();
        const livePref = String(liveCfg?.preferredQuality || "chunked").toLowerCase();
        if (requestEpoch !== this.channelEpoch || contextId && (!this.mediaContexts.getContext(contextId) || this.qualityRestoreByContext.get(contextId) !== ctxQualityState) || (contextId ? (this.mediaContexts.getContext(contextId)?.adState?.lastAdSeenTs || 0) !== adActivityAtStart : this.lastAdSignalAt !== adActivityAtStart) || signal?.aborted || !liveCfg?.enabled || (contextId ? this.mediaContexts.getContext(contextId)?.adState?.isAdActive : this.status.isAdActive) || preferredAtDowngrade && livePref !== preferredAtDowngrade) {
          if (contextId && ctxQualityState?.candidate?.acquisitionId === acquired?.acquisitionId) {
            ctxQualityState.candidate = null;
          } else if (acquired && this.pendingVerifiedCleanMaster?.acquisitionId === acquired.acquisitionId) {
            this.pendingVerifiedCleanMaster = null;
          }
          if (requestEpoch === this.channelEpoch && preferredAtDowngrade && livePref !== preferredAtDowngrade) {
            this.downgradedQualitySince = 0;
            this.qualityRestoreAttemptsCount = 0;
            this.downgradePreferredQuality = null;
            this.qualityRestoreHandoff = null;
            this.#updateStatus({
              isDowngradedQuality: false,
              preferredQuality: liveCfg.preferredQuality || "chunked",
              qualityRestoreState: "cancelled-user"
            });
          }
          return false;
        }
        if (!acquired) {
          this.logger.warn("Stage2N", "Original-quality clean candidate was not acquired", {
            channel,
            contextId,
            reason: this.status.lastCleanMasterRejectionReason || this.status.lastCleanMasterOutcome || "no-candidate",
            candidateRejections: this.status.lastCleanMasterCandidateRejections || [],
            attempt: ctxQualityState?.attempts ?? this.qualityRestoreAttemptsCount
          });
          this.#updateStatus({
            qualityRestoreState: (ctxQualityState?.attempts ?? this.qualityRestoreAttemptsCount) >= QUALITY_RESTORE_MAX_ATTEMPTS ? "exhausted" : "waiting"
          });
          return false;
        }
        const bestHeight = typeof acquired === "object" ? acquired.bestHeight || 0 : 0;
        const bestFrameRate = typeof acquired === "object" ? acquired.bestFrameRate || 0 : 0;
        const meetsOriginal = bestHeight >= sourceQualityMeta.height && bestFrameRate >= Math.max(0, (sourceQualityMeta.frameRate || 0) - 1);
        if (!meetsOriginal) {
          this.logger.warn("Stage2N", "Original-quality candidate rejected because it did not meet the saved source quality", {
            channel,
            contextId,
            candidateResolution: acquired.bestResolution || null,
            candidateHeight: bestHeight,
            candidateFrameRate: bestFrameRate,
            requiredHeight: sourceQualityMeta.height,
            requiredFrameRate: sourceQualityMeta.frameRate || 0
          });
          this.#updateStatus({
            qualityRestoreState: (ctxQualityState?.attempts ?? this.qualityRestoreAttemptsCount) >= QUALITY_RESTORE_MAX_ATTEMPTS ? "exhausted" : "waiting"
          });
          return false;
        }
        if (ctxQualityState) {
          const acquiredCandidate = acquired && typeof acquired === "object" ? acquired : null;
          const pending = this.pendingVerifiedCleanMaster?.acquisitionId === acquiredCandidate?.acquisitionId ? this.pendingVerifiedCleanMaster : null;
          ctxQualityState.candidate = {
            ...pending || {},
            ...acquiredCandidate || {},
            masterManifest: acquiredCandidate?.masterManifest || acquiredCandidate?.manifest || pending?.masterManifest || null,
            channel,
            epoch: requestEpoch,
            expiresAt: pending?.expiresAt || Date.now() + 4500
          };
          ctxQualityState.restoreState = "candidate-ready";
          ctxQualityState.isDowngraded = true;
        }
        this.#updateStatus({
          bestAcquiredResolution: acquired.bestResolution || sourceQualityMeta.resolution || null,
          bestAcquiredLabel: acquired.bestLabel || sourceQualityMeta.label || null,
          ...!ctxQualityState ? { qualityRestoreState: "candidate-ready" } : {},
          decodedResolution: contextId ? this.#getDecodedVideoResolutionForContext(contextId) : this.#getDecodedVideoResolution()
        });
        this.logger.info("Stage2N", `Original-quality candidate ready for "${channel}" (awaiting handoff)`, {
          resolution: acquired.bestResolution || this.sourceQualityMeta.resolution,
          frameRate: bestFrameRate || this.sourceQualityMeta.frameRate
        });
        return true;
      } finally {
        if (ctxQualityState) {
          ctxQualityState.inFlight = false;
        } else {
          this.qualityRestoreInFlight = false;
        }
      }
    }
    #selectQualityUpgradeVariant(primaryRendition, parsedMaster, targetMeta, unsupportedCodecKeys = null) {
      if (!primaryRendition || !parsedMaster || !targetMeta || !targetMeta.height) {
        return { uri: null, reason: "missing-upgrade-metadata" };
      }
      if (primaryRendition.isAudioOnly || primaryRendition.hasMediaError) {
        return { uri: null, reason: "primary-not-upgradeable" };
      }
      const activeVideo = this.#findPrimaryVideo();
      if (activeVideo?.error) {
        return { uri: null, reason: "player-error-state" };
      }
      const pDet = primaryRendition.codecDetails || parseCodecDetails(primaryRendition.codecs);
      const expectedAudioGroup = primaryRendition.audioGroup || primaryRendition.audio || null;
      const declaredAudioGroups = new Set(
        parsedMaster.mediaTags.filter((m) => m.type === "AUDIO").map((m) => m.groupId).filter(Boolean)
      );
      const hasMseApi = typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function";
      const hasCanPlayApi = typeof activeVideo?.canPlayType === "function";
      const primaryHeight = primaryRendition.height || 0;
      const primaryFps = primaryRendition.frameRate || 0;
      const candidates = parsedMaster.variants.filter((v) => {
        if (!v.resolvedUri || !v.codecs) return false;
        if (unsupportedCodecKeys?.has(this.#getMediaCapabilityKey(v))) return false;
        const vHeight = v.height || 0;
        const vFps = v.frameRate || 0;
        const improvesCurrent = vHeight > primaryHeight || vHeight === primaryHeight && vFps > primaryFps + 1;
        const meetsTarget = vHeight >= targetMeta.height && vFps >= Math.max(0, (targetMeta.frameRate || 0) - 1);
        if (!improvesCurrent || !meetsTarget) return false;
        const vDet = v.codecDetails || parseCodecDetails(v.codecs);
        if (!vDet.videoFamily || vDet.videoFamily === "unknown") return false;
        if (pDet.videoFamily && pDet.videoFamily !== "unknown") {
          if (pDet.videoFamily !== vDet.videoFamily) return false;
        } else if (vDet.videoFamily !== "avc1") {
          return false;
        }
        if (primaryRendition.indexedFromMaster || pDet.audioFamily) {
          if (Boolean(pDet.audioFamily) !== Boolean(vDet.audioFamily)) return false;
          if (pDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) return false;
        }
        if (primaryRendition.indexedFromMaster && Boolean(expectedAudioGroup) !== Boolean(v.audioGroup)) {
          return false;
        }
        if (v.audioGroup && !declaredAudioGroups.has(v.audioGroup)) return false;
        if (expectedAudioGroup && v.audioGroup !== expectedAudioGroup) return false;
        const mime = `video/mp4; codecs="${v.codecs}"`;
        if (hasMseApi) {
          if (!MediaSource.isTypeSupported(mime)) return false;
        } else if (hasCanPlayApi) {
          const support = activeVideo.canPlayType(mime);
          if (support !== "probably" && support !== "maybe") return false;
        } else {
          return false;
        }
        return true;
      }).sort(
        (a, b) => (b.height || 0) - (a.height || 0) || (b.frameRate || 0) - (a.frameRate || 0) || (b.bandwidth || 0) - (a.bandwidth || 0)
      );
      if (candidates.length === 0) {
        return { uri: null, reason: "no-compatible-upgrade-variant" };
      }
      return {
        uri: candidates[0].resolvedUri,
        reason: null,
        selectedVariant: candidates[0],
        upgradeMode: "cross-quality-upgrade"
      };
    }
    async #tryActiveQualityHandoffMedia(channel, requestEpoch, primaryUrl, parsedPrimary, primaryManifest, cfg, signal, contextId = null) {
      const qualityState = contextId ? this.#getQualityRestoreState(contextId) : null;
      if (qualityState ? qualityState.handoffInFlight : this.qualityHandoffInFlight) {
        return null;
      }
      const p = qualityState?.candidate || this.pendingVerifiedCleanMaster;
      const candidateId = p?.acquisitionId ?? null;
      const clearOwnedPending = () => {
        if (qualityState && qualityState.candidate?.acquisitionId === candidateId) {
          qualityState.candidate = null;
          qualityState.restoreState = "waiting";
        } else if (candidateId !== null && this.pendingVerifiedCleanMaster?.acquisitionId === candidateId) {
          this.pendingVerifiedCleanMaster = null;
        }
      };
      const isContextValid = () => {
        const liveCfg = this.configStore.get();
        const livePref = String(liveCfg?.preferredQuality || "chunked").toLowerCase();
        if (requestEpoch !== this.channelEpoch || (contextId ? this.mediaContexts.getContext(contextId)?.channel !== channel : this.currentChannel !== channel)) return { ok: false, stale: true };
        if (!liveCfg?.enabled || signal?.aborted || (contextId ? this.mediaContexts.getContext(contextId)?.adState?.isAdActive : this.status.isAdActive)) return { ok: false, stale: false };
        if (!(qualityState ? qualityState.isDowngraded && qualityState.restoreState === "candidate-ready" : this.status.isDowngradedQuality && this.status.qualityRestoreState === "candidate-ready")) {
          return { ok: false, stale: false };
        }
        const preferredAtDowngrade = qualityState?.preferredQuality || this.downgradePreferredQuality;
        if (preferredAtDowngrade && livePref !== preferredAtDowngrade) {
          return { ok: false, stale: false, userCancelled: true, pref: liveCfg.preferredQuality || "chunked" };
        }
        const currentCandidate = qualityState?.candidate || this.pendingVerifiedCleanMaster;
        if (!currentCandidate || currentCandidate.acquisitionId !== candidateId) {
          return { ok: false, stale: true };
        }
        if (currentCandidate.expiresAt <= Date.now()) {
          return { ok: false, stale: false, expired: true };
        }
        return { ok: true };
      };
      const initialCheck = isContextValid();
      if (!initialCheck.ok) {
        if (initialCheck.expired) clearOwnedPending();
        if (!initialCheck.stale && requestEpoch === this.channelEpoch) {
          if (initialCheck.userCancelled) {
            this.downgradedQualitySince = 0;
            this.qualityRestoreAttemptsCount = 0;
            this.downgradePreferredQuality = null;
            this.qualityRestoreHandoff = null;
            this.#updateStatus({
              isDowngradedQuality: false,
              preferredQuality: initialCheck.pref,
              qualityRestoreState: "cancelled-user"
            });
          } else if (this.status.isDowngradedQuality && this.status.qualityRestoreState === "candidate-ready") {
            if (qualityState) qualityState.restoreState = "waiting";
            else this.#updateStatus({ qualityRestoreState: "waiting" });
          }
        }
        return null;
      }
      const masterUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8`;
      const parsedMaster = parseMasterRenditions(p.masterManifest, masterUrl, cfg.preferredQuality);
      const primaryRendition = this.#identifyPrimaryRendition(primaryUrl, parsedPrimary);
      const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      const unsupportedCodecKeys = await this.#getExplicitlyUnsupportedCodecKeys(parsedMaster, { signal, requestEpoch, configKey });
      const postCapabilityCheck = isContextValid();
      if (!postCapabilityCheck.ok || unsupportedCodecKeys === null) {
        if (postCapabilityCheck.expired) clearOwnedPending();
        return false;
      }
      let selection = this.#selectCompatibleCleanVariant(primaryRendition, parsedMaster, {
        allowAdaptiveFallback: false,
        unsupportedCodecKeys
      });
      if (!selection.uri) {
        selection = this.#selectQualityUpgradeVariant(primaryRendition, parsedMaster, qualityState?.sourceQualityMeta || this.sourceQualityMeta, unsupportedCodecKeys);
      }
      if (!selection.uri) {
        clearOwnedPending();
        if (acquiredProfileId && acquiredProfileId !== "proxy") {
          this.incompatibleRenditionProfiles.delete(acquiredProfileId);
        }
        if (requestEpoch === this.channelEpoch) {
          this.#updateStatus({
            qualityRestoreState: "waiting",
            lastMidRollCleanMediaReason: selection.reason,
            ...selection.mismatchCounts ? { lastMidRollMismatchCounts: { ...selection.mismatchCounts } } : {}
          });
        }
        return null;
      }
      if (qualityState) qualityState.handoffInFlight = true;
      else this.qualityHandoffInFlight = true;
      try {
        const res = await this.nativeFetch(selection.uri, {
          method: "GET",
          credentials: "omit",
          signal
        });
        const postFetch = isContextValid();
        if (!postFetch.ok) {
          if (!postFetch.stale) clearOwnedPending();
          if (postFetch.userCancelled && requestEpoch === this.channelEpoch) {
            this.downgradedQualitySince = 0;
            this.qualityRestoreAttemptsCount = 0;
            this.downgradePreferredQuality = null;
            this.qualityRestoreHandoff = null;
            this.#updateStatus({
              isDowngradedQuality: false,
              preferredQuality: postFetch.pref,
              qualityRestoreState: "cancelled-user"
            });
          } else if (!postFetch.stale && requestEpoch === this.channelEpoch && this.status.isDowngradedQuality) {
            this.#updateStatus({ qualityRestoreState: "waiting" });
          }
          return null;
        }
        if (!res?.ok) {
          clearOwnedPending();
          this.#updateStatus({ qualityRestoreState: "waiting", lastMidRollCleanMediaReason: "media-http-error" });
          return null;
        }
        const effectiveMediaUrl = res.url || selection.uri;
        const rawMediaText = await res.text();
        const postBody = isContextValid();
        if (!postBody.ok) {
          if (!postBody.stale) clearOwnedPending();
          if (postBody.userCancelled && requestEpoch === this.channelEpoch) {
            this.downgradedQualitySince = 0;
            this.qualityRestoreAttemptsCount = 0;
            this.downgradePreferredQuality = null;
            this.qualityRestoreHandoff = null;
            this.#updateStatus({
              isDowngradedQuality: false,
              preferredQuality: postBody.pref,
              qualityRestoreState: "cancelled-user"
            });
          } else if (!postBody.stale && requestEpoch === this.channelEpoch && this.status.isDowngradedQuality) {
            this.#updateStatus({ qualityRestoreState: "waiting" });
          }
          return null;
        }
        if (!rawMediaText || !isMediaPlaylist(rawMediaText)) {
          clearOwnedPending();
          this.#updateStatus({ qualityRestoreState: "waiting", lastMidRollCleanMediaReason: "invalid-media-manifest" });
          return null;
        }
        const resolvedMediaText = resolveMediaPlaylistUris(rawMediaText, effectiveMediaUrl);
        const validation = validateMediaPlaylist(resolvedMediaText);
        const parsedClean = parseMediaPlaylist(resolvedMediaText);
        if (!validation.valid || parsedClean.segments.length === 0 || parsedClean.adSegments > 0 || hasAdMarkers(resolvedMediaText)) {
          clearOwnedPending();
          this.#updateStatus({ qualityRestoreState: "waiting", lastMidRollCleanMediaReason: "invalid-media-structure" });
          return null;
        }
        if (!areMediaPlaylistsCompatible(
          parsedPrimary,
          parsedClean,
          effectiveMediaUrl,
          primaryManifest,
          resolvedMediaText,
          { isPreRoll: false, primaryBaseUrl: primaryUrl }
        )) {
          clearOwnedPending();
          this.#updateStatus({ qualityRestoreState: "waiting", lastMidRollCleanMediaReason: "incompatible-media-timeline" });
          return null;
        }
        clearOwnedPending();
        if (!contextId) {
          this.#indexMasterRenditions(masterUrl, p.masterManifest);
          this.channelMasterAcquired = true;
          this.establishedMasterAcquisitionId = p.acquisitionId;
          this.contaminatedAcquisitionId = null;
        }
        this.#recordQualityRestoreHandoff(channel, requestEpoch, contextId);
        if (qualityState) qualityState.candidate = null;
        this.#updateStatus({
          ...!qualityState ? { qualityRestoreState: "handed-off" } : {},
          cleanMasterDeliveredCount: this.status.cleanMasterDeliveredCount + 1,
          lastMidRollCleanMediaReason: null
        });
        this.logger.info("Stage2N", `Active quality handoff delivered for "${channel}"`, {
          resolution: selection.selectedVariant?.resolution || null,
          frameRate: selection.selectedVariant?.frameRate ?? null
        });
        return resolvedMediaText;
      } catch {
        if (requestEpoch === this.channelEpoch && this.currentChannel === channel) {
          clearOwnedPending();
          if (this.status.isDowngradedQuality && this.status.qualityRestoreState === "candidate-ready") {
            this.#updateStatus({ qualityRestoreState: "waiting" });
          }
        }
        return null;
      } finally {
        if (qualityState) qualityState.handoffInFlight = false;
        else this.qualityHandoffInFlight = false;
      }
    }
    #getBufferAheadSeconds(contextId = null) {
      if (typeof document === "undefined") return null;
      const video = this.#findPrimaryVideo(false, contextId);
      if (!video || !video.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length < 0) return null;
      const currentTime = Number(video.currentTime);
      if (!Number.isFinite(currentTime) || currentTime < 0) return null;
      if (video.buffered.length === 0) return 0;
      for (let i = 0; i < video.buffered.length; i += 1) {
        let start;
        let end;
        try {
          start = Number(video.buffered.start(i));
          end = Number(video.buffered.end(i));
        } catch {
          return null;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
        if (start <= currentTime + 0.05 && end >= currentTime - 0.05) {
          const ahead = Math.max(0, end - currentTime);
          if (ahead > MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS) return null;
          return Number(ahead.toFixed(3));
        }
      }
      return null;
    }
    #hasUninitializedPlaybackTimeline(contextId = null) {
      const video = this.#findPrimaryVideo(false, contextId);
      if (!video || video.error || video.seeking || !video.buffered) return false;
      const readyState = Number(video.readyState);
      const currentTime = Number(video.currentTime);
      let bufferedLength;
      try {
        bufferedLength = Number(video.buffered.length);
      } catch {
        return false;
      }
      if (!Number.isFinite(readyState) || readyState < 0 || readyState > 2 || !Number.isFinite(currentTime) || currentTime < 0 || currentTime > 0.1 || bufferedLength !== 0) return false;
      const decodedFrames = this.#getDecodedFrameCount(video);
      const noDecodedFrames = decodedFrames === 0 || decodedFrames === null && Number(video.videoWidth || 0) === 0 && Number(video.videoHeight || 0) === 0;
      return noDecodedFrames;
    }
    #hasObservedPlaybackTimeline(contextId = null) {
      const video = this.#findPrimaryVideo(false, contextId);
      if (!video || video.error || video.seeking) return false;
      const currentTime = Number(video.currentTime);
      if (Number.isFinite(currentTime) && currentTime > 0.1) return true;
      try {
        if (Number(video.buffered?.length) > 0) return true;
      } catch {
        return false;
      }
      return (this.#getDecodedFrameCount(video) || 0) > 0;
    }
    #getDecodedFrameCount(video) {
      try {
        const standard = Number(video?.getVideoPlaybackQuality?.()?.totalVideoFrames);
        if (Number.isFinite(standard) && standard >= 0) return standard;
        const webkit = Number(video?.webkitDecodedFrameCount);
        if (Number.isFinite(webkit) && webkit >= 0) return webkit;
        const gecko = Number(video?.mozPresentedFrames);
        if (Number.isFinite(gecko) && gecko >= 0) return gecko;
      } catch {
      }
      return null;
    }
    #getDisjointTimelineGap(video) {
      if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length < 2) return null;
      let maxGap = 0;
      let prevEnd = null;
      let gapInfo = null;
      try {
        for (let i = 0; i < video.buffered.length; i += 1) {
          const start = Number(video.buffered.start(i));
          const end = Number(video.buffered.end(i));
          if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
          if (prevEnd !== null && start - prevEnd > maxGap) {
            maxGap = start - prevEnd;
            gapInfo = {
              gapSeconds: Number(maxGap.toFixed(3)),
              prevEnd: Number(prevEnd.toFixed(3)),
              nextStart: Number(start.toFixed(3)),
              rangeCount: video.buffered.length
            };
          }
          prevEnd = prevEnd === null ? end : Math.max(prevEnd, end);
        }
      } catch {
        return null;
      }
      if (gapInfo && gapInfo.gapSeconds >= MAX_SAFE_TIMELINE_JUMP_SECONDS) {
        const now = Date.now();
        const playerEntry = this.playerRegistry.getPlayerByElement(video);
        const ctxId = playerEntry?.contextId || null;
        const brokenHandoff = this.#getVerifiedHandoff(ctxId);
        const gapBucket = Math.round(gapInfo.gapSeconds / 60);
        const key = `${playerEntry?.id || "main"}:${gapBucket}`;
        const gapSignature = `${playerEntry?.id || "main"}:${Math.round(gapInfo.nextStart / 60)}`;
        const prevGapInfo = this.handledDisjointGapSignatures.get(gapSignature) || null;
        const isNewGapForHandoff = !prevGapInfo || brokenHandoff && Number(brokenHandoff.deliveredAt || 0) > prevGapInfo.firstSeenAt && gapInfo.gapSeconds > prevGapInfo.maxGapSeconds + 2;
        if (brokenHandoff && isNewGapForHandoff) {
          if (this.handledDisjointGapSignatures.size >= 64) {
            this.handledDisjointGapSignatures.delete(this.handledDisjointGapSignatures.keys().next().value);
          }
          this.handledDisjointGapSignatures.set(gapSignature, {
            firstSeenAt: now,
            maxGapSeconds: Math.max(prevGapInfo?.maxGapSeconds || 0, gapInfo.gapSeconds)
          });
          if (brokenHandoff.profileId && brokenHandoff.profileId !== "proxy") {
            this.contaminatedProfileCooldowns.set(brokenHandoff.profileId, now + CLEAN_MASTER_PROFILE_COOLDOWN_MS);
            this.#clearVerifiedPtsCacheForProfile(brokenHandoff.channel, brokenHandoff.epoch, brokenHandoff.profileId);
          }
          if (ctxId) {
            this.verifiedCleanMediaHandoffsByContext.delete(ctxId);
            this.cleanMediaPreparationsByContext.delete(ctxId);
            this.handoffProgressByContext.delete(ctxId);
          } else {
            this._legacyCleanMediaPreparationInFlight = null;
            this.handoffProgressByContext.delete("__legacy__");
          }
          if (this.verifiedCleanMediaHandoff === brokenHandoff) this.verifiedCleanMediaHandoff = null;
          const tlKey = this.#getWatchdogContextKey(ctxId);
          if (tlKey) {
            this.recoveryManager.recordWatchdogSignal({
              contextId: tlKey,
              channelEpoch: this.channelEpoch,
              trigger: "recurring-timeline-incompatibility",
              action: "mse-disjoint-gap-detected",
              now
            });
            this.#syncWatchdogStatus();
          }
        } else if (!prevGapInfo) {
          if (this.handledDisjointGapSignatures.size >= 64) {
            this.handledDisjointGapSignatures.delete(this.handledDisjointGapSignatures.keys().next().value);
          }
          this.handledDisjointGapSignatures.set(gapSignature, {
            firstSeenAt: now,
            maxGapSeconds: gapInfo.gapSeconds
          });
        }
        if (this.lastTimelineGapLog.key !== key || now - this.lastTimelineGapLog.at >= 1e4) {
          this.lastTimelineGapLog = { key, at: now };
          this.logger.warn("Engine", "Large MSE buffer timeline discontinuity detected", {
            ...gapInfo,
            playerId: playerEntry?.id || null,
            contextId: ctxId,
            cooledProfileId: brokenHandoff && isNewGapForHandoff ? brokenHandoff.profileId || null : null,
            persistentExistingGap: !isNewGapForHandoff,
            currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
            readyState: Number.isFinite(Number(video.readyState)) ? Number(video.readyState) : null
          });
          this.#updateStatus({ lastTimelineGapSeconds: gapInfo.gapSeconds });
        }
        return gapInfo;
      }
      return null;
    }
    #requestVideoPlay(video, context, { onResolved, onRejected, allowPaused = false } = {}) {
      if (!video || video.paused && !allowPaused || this.stallPlayRejected || typeof video.play !== "function") return false;
      const reqOwner = this.#inferRecoveryOwner(context);
      const playerEntryForOwner = this.playerRegistry.getPlayerByElement(video);
      const prevOwnerEntry = this.recoveryOwnerByVideo.get(video);
      const hadSameOwner = Boolean(prevOwnerEntry && prevOwnerEntry.epoch === this.channelEpoch && Date.now() < prevOwnerEntry.expiresAt && prevOwnerEntry.owner === reqOwner);
      if (!this.#claimRecoveryOwner(video, reqOwner, playerEntryForOwner?.contextId || null)) {
        return false;
      }
      const timelineGap = this.#getDisjointTimelineGap(video);
      const readyState = Number.isFinite(Number(video.readyState)) ? Number(video.readyState) : 0;
      if (timelineGap && readyState < 2) {
        if (!hadSameOwner && reqOwner !== "pbp-scenario-a" && !this.pendingRecoveryPlayByVideo.has(video)) {
          this.#releaseRecoveryOwner(video, reqOwner);
        }
        this.logger.debug("Engine", "Deferred recovery play() while MSE timeline discontinuity settles", {
          context,
          readyState,
          gapSeconds: timelineGap.gapSeconds
        });
        return false;
      }
      const requestEpoch = this.channelEpoch;
      const now = Date.now();
      const pending = this.pendingRecoveryPlayByVideo.get(video);
      if (pending && requestEpoch === pending.epoch) {
        pending.onResolved.push(onResolved);
        pending.onRejected.push(onRejected);
        this.logger.warn("Engine", "Concurrent recovery play request coalesced for the same video element", {
          recoveryActionSequence: pending.requestId,
          firstContext: pending.context,
          concurrentContext: context,
          playerId: pending.playerId,
          contextId: pending.contextId,
          pendingDurationMs: Math.max(0, now - pending.requestedAt)
        });
        return true;
      }
      const playerEntry = this.playerRegistry.getPlayerByElement(video);
      const record = {
        requestId: ++this.recoveryPlaySequence,
        epoch: requestEpoch,
        context,
        contextId: playerEntry?.contextId || this.stallVideoContextId || this.postAdRecoveryContextId || null,
        playerId: playerEntry?.id || null,
        requestedAt: now,
        beforeTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
        beforeFrames: this.#getDecodedFrameCount(video),
        state: "pending",
        onResolved: [onResolved],
        onRejected: [onRejected]
      };
      this.pendingRecoveryPlayByVideo.set(video, record);
      this.latestRecoveryPlayByVideo.set(video, record);
      const settle = (state, error = null) => {
        record.state = state;
        record.settledAt = Date.now();
        if (this.pendingRecoveryPlayByVideo.get(video) === record) this.pendingRecoveryPlayByVideo.delete(video);
        if (reqOwner !== "pbp-scenario-a" && !this.pendingRecoveryPlayByVideo.has(video)) {
          this.#releaseRecoveryOwner(video, reqOwner);
        }
        if (requestEpoch !== this.channelEpoch) return;
        if (state === "resolved") {
          for (const callback of record.onResolved) callback?.();
          this.logger.debug("Engine", "Recovery play() resolved", {
            recoveryActionSequence: record.requestId,
            context,
            contextId: record.contextId,
            playerId: record.playerId,
            elapsedMs: Math.max(0, record.settledAt - record.requestedAt),
            paused: Boolean(video.paused),
            currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
            readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
            decodedFrames: this.#getDecodedFrameCount(video)
          });
          return;
        }
        if (this.#findPrimaryVideo() !== video) return;
        this.stallPlayRejected = true;
        for (const callback of record.onRejected) callback?.(error);
        this.logger.debug("Engine", "Recovery play() rejected", {
          recoveryActionSequence: record.requestId,
          context,
          contextId: record.contextId,
          playerId: record.playerId,
          reason: error?.message || "rejected",
          elapsedMs: Math.max(0, record.settledAt - record.requestedAt),
          paused: Boolean(video.paused),
          readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
          networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null
        });
      };
      try {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.then === "function") {
          playPromise.then(() => settle("resolved"), (error) => settle("rejected", error));
        } else settle("resolved");
        return true;
      } catch (err) {
        settle("rejected", err);
        return false;
      }
    }
    #getRecoveryPlayCorrelation(video, now = Date.now()) {
      const request = video ? this.latestRecoveryPlayByVideo.get(video) : null;
      if (!request || request.epoch !== this.channelEpoch || now - request.requestedAt > 1e4) return null;
      const currentTime = Number(video.currentTime);
      const frames = this.#getDecodedFrameCount(video);
      const timeAdvanced = Number.isFinite(currentTime) && Number.isFinite(request.beforeTime) && currentTime - request.beforeTime >= 0.05;
      const framesAdvanced = frames !== null && request.beforeFrames !== null && frames > request.beforeFrames;
      const contextId = this.playerRegistry.getPlayerByElement(video)?.contextId || request.contextId || null;
      return {
        recoveryActionSequence: request.requestId,
        context: request.context,
        contextId,
        playerId: request.playerId,
        requestState: request.state,
        ageMs: Math.max(0, now - request.requestedAt),
        timeAdvancedSinceRequest: timeAdvanced,
        framesAdvancedSinceRequest: framesAdvanced,
        activeRecoverySystems: {
          adStallGuard: this.stallTimer !== null,
          contextPostAdRecovery: Boolean(contextId && this.postAdRecoveryTimersByContext.has(contextId)),
          legacyPostAdRecovery: this.postAdRecoveryTimer !== null,
          postAdStabilityMonitor: Boolean(contextId && this.postAdStabilityMonitors.has(contextId))
        },
        sourceAttribution: "correlation-only"
      };
    }
    #isDocumentHidden() {
      try {
        return typeof document !== "undefined" && (document.hidden === true || document.visibilityState === "hidden");
      } catch {
        return false;
      }
    }
    #isVideoInPiP(video) {
      try {
        return Boolean(video && typeof document !== "undefined" && document.pictureInPictureElement === video);
      } catch {
        return false;
      }
    }
    #hasRecoverableBufferGap(video) {
      if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length <= 0) return false;
      const currentTime = Number(video.currentTime);
      if (!Number.isFinite(currentTime) || currentTime < 0) return false;
      const ranges = [];
      try {
        for (let i = 0; i < video.buffered.length; i += 1) {
          const start = Number(video.buffered.start(i));
          const end = Number(video.buffered.end(i));
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return false;
          ranges.push({ start, end });
        }
      } catch {
        return false;
      }
      const currentRange = ranges.find(({ start, end }) => start <= currentTime + 0.05 && end >= currentTime - 0.05);
      if (currentRange && Math.max(0, currentRange.end - currentTime) >= 0.5) return false;
      const nextRange = ranges.find(({ start, end }) => start > currentTime + 0.1 && end - start >= 0.1);
      return Boolean(nextRange && nextRange.start - currentTime <= MAX_BUFFER_GAP_SEEK_SECONDS);
    }
    #isUserPlaybackEvent(event, video) {
      if (!event) return false;
      if (event.type === "keydown" && GLOBAL_MEDIA_KEYS.has(event.key)) {
        this.lastMediaKeyAt = Date.now();
        return true;
      }
      const target = event.target;
      const playerSel = '[data-a-target="video-player"], .video-player, [data-a-target*="pbp"], [data-test-selector*="pbp"], .picture-by-picture-player';
      let fsEl = null;
      try {
        fsEl = typeof document !== "undefined" ? document.fullscreenElement || document.webkitFullscreenElement : null;
      } catch {
        fsEl = null;
      }
      const container = video?.closest?.(playerSel) || null;
      const pointerInsidePlayer = target === video || Boolean(container && target?.closest?.(playerSel) === container) || Boolean(fsEl && target && (target === fsEl || fsEl.contains?.(target)));
      if (event.type === "pointerdown" && pointerInsidePlayer) return true;
      if (event.type === "keydown" && PLAYER_SHORTCUT_KEYS.has(event.key)) {
        const activeContainer = typeof document !== "undefined" ? document.activeElement?.closest?.(playerSel) : null;
        if (container && activeContainer && activeContainer === container) return true;
        if (fsEl && document?.activeElement && (document.activeElement === fsEl || fsEl.contains?.(document.activeElement))) return true;
      }
      return false;
    }
    #getPauseCallerAttribution(video, pausedAt = Date.now(), contextId = null) {
      const raw = video ? this.lastPauseAttributionByVideo.get(video) : null;
      const freshCall = raw && pausedAt - raw.at <= 1500 ? raw : null;
      return {
        source: freshCall ? freshCall.source : "event-only-no-native-wrapper",
        callAgeMs: freshCall ? Math.max(0, pausedAt - freshCall.at) : null,
        stack: freshCall ? freshCall.stack : [],
        inFullscreen: Boolean(typeof document !== "undefined" && (document.fullscreenElement || document.webkitFullscreenElement)),
        inPiP: this.#isVideoInPiP(video),
        documentHidden: this.#isDocumentHidden(),
        userGestureAgeMs: this.lastUserGestureAt > 0 ? Math.max(0, pausedAt - this.lastUserGestureAt) : null,
        mediaKeyAgeMs: this.lastMediaKeyAt > 0 ? Math.max(0, pausedAt - this.lastMediaKeyAt) : null,
        mediaSessionPauseAgeMs: this.lastMediaSessionPauseAt > 0 ? Math.max(0, pausedAt - this.lastMediaSessionPauseAt) : null,
        hasBufferGap: this.#hasRecoverableBufferGap(video),
        activeSystems: {
          adStallGuard: this.stallTimer !== null,
          postAdRecovery: Boolean(contextId ? this.postAdRecoveryTimersByContext.has(contextId) : this.postAdRecoveryTimer !== null),
          stabilityMonitor: Boolean(this.postAdStabilityMonitors.has(contextId || "__legacy__")),
          qualityRestoreInFlight: Boolean(
            contextId ? this.qualityRestoreByContext.get(contextId)?.inFlight : this.qualityRestoreInFlight
          )
        }
      };
    }
    #classifyPauseOrigin(video, contextId, localUserGestureAt, deliveredCleanMedia, pausedAt = Date.now()) {
      const playerEntry = video ? this.playerRegistry.getPlayerByElement(video) : null;
      const effectiveUserGestureAt = Math.max(localUserGestureAt || 0, this.lastUserGestureAt || 0);
      const recentGesture = effectiveUserGestureAt > 0 && pausedAt - effectiveUserGestureAt <= STALL_USER_GESTURE_WINDOW_MS;
      const recentMediaKey = this.lastMediaKeyAt > 0 && pausedAt - this.lastMediaKeyAt <= STALL_USER_GESTURE_WINDOW_MS;
      const recentMediaSession = this.lastMediaSessionPauseAt > 0 && pausedAt - this.lastMediaSessionPauseAt <= STALL_USER_GESTURE_WINDOW_MS;
      if (recentGesture || recentMediaKey || recentMediaSession || playerEntry?.userPaused === true) {
        return "user";
      }
      if (this.#isVideoInPiP(video)) {
        return "pip-control";
      }
      if (deliveredCleanMedia) {
        return "unattributed-after-clean-handoff";
      }
      if (this.#isDocumentHidden()) {
        return "background-preserved";
      }
      const hasLowReadyState = video != null && Number.isFinite(Number(video.readyState)) && Number(video.readyState) <= 2;
      const hasBufferGap = this.#hasRecoverableBufferGap(video);
      if (hasBufferGap || hasLowReadyState) {
        return "unattributed-after-clean-progress";
      }
      return "unknown-preserved";
    }
    #hasActivePostAdOwnerForVideo(video) {
      if (!video) return false;
      if (this.postAdRecoveryMeta?.videoElement === video && this.postAdRecoveryTimer !== null) return true;
      for (const meta of this.postAdRecoveryMetaByContext.values()) {
        if (meta?.videoElement === video) return true;
      }
      for (const monitor of this.postAdStabilityMonitors.values()) {
        if (monitor?.video === video) return true;
      }
      return false;
    }
    #installPauseDiagnostics() {
      if (this.pauseObserverInstalled) return;
      const engine = this;
      try {
        const proto = globalThis.HTMLMediaElement?.prototype;
        if (proto && typeof proto.pause === "function") {
          const desc = Object.getOwnPropertyDescriptor(proto, "pause");
          if (!desc || desc.configurable || desc.writable) {
            const origPause = proto.pause;
            const taPauseObserverWrapper = function taPauseObserverWrapper2() {
              try {
                const pausedAt = Date.now();
                const stack = sanitizePauseStack(new Error().stack);
                engine.lastPauseAttributionByVideo.set(this, {
                  at: pausedAt,
                  source: "native-pause-call",
                  stack
                });
              } catch {
              }
              return origPause.apply(this, arguments);
            };
            this.origMediaPause = origPause;
            this.pauseObserverWrapper = taPauseObserverWrapper;
            proto.pause = taPauseObserverWrapper;
            this.pauseObserverInstalled = true;
          }
        }
      } catch {
      }
      try {
        const mediaSession = globalThis.navigator?.mediaSession;
        if (mediaSession && typeof mediaSession.setActionHandler === "function") {
          const origSetActionHandler = mediaSession.setActionHandler;
          const wrappedSetActionHandler = function(action, handler) {
            if ((action === "pause" || action === "stop") && typeof handler === "function") {
              const wrappedHandler = function(...args) {
                try {
                  engine.lastMediaSessionPauseAt = Date.now();
                } catch {
                }
                return handler.apply(this, args);
              };
              return origSetActionHandler.call(this, action, wrappedHandler);
            }
            return origSetActionHandler.apply(this, arguments);
          };
          this.origSetActionHandler = origSetActionHandler;
          this.mediaSessionWrapper = wrappedSetActionHandler;
          mediaSession.setActionHandler = wrappedSetActionHandler;
        }
      } catch {
      }
    }
    #uninstallPauseDiagnostics() {
      try {
        const proto = globalThis.HTMLMediaElement?.prototype;
        if (proto && this.pauseObserverWrapper && proto.pause === this.pauseObserverWrapper && this.origMediaPause) {
          proto.pause = this.origMediaPause;
        }
      } catch {
      }
      try {
        const mediaSession = globalThis.navigator?.mediaSession;
        if (mediaSession && this.mediaSessionWrapper && mediaSession.setActionHandler === this.mediaSessionWrapper && this.origSetActionHandler) {
          mediaSession.setActionHandler = this.origSetActionHandler;
        }
      } catch {
      }
      this.pauseObserverInstalled = false;
      this.origMediaPause = null;
      this.pauseObserverWrapper = null;
      this.origSetActionHandler = null;
      this.mediaSessionWrapper = null;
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
          this.activeAdContext = null;
          this.activeAdPlaylistUrl = null;
          this.activeAdRangeIds.clear();
          this.#updateStatus({
            isAdActive: false,
            activeStage: this.status.proxyStatus === "ok" ? "stage-1-proxy" : "idle",
            activeProfile: null,
            playbackOutcome: "unknown"
          });
        }
      }, AD_HOLD_WINDOW_MS);
    }
    #detachStallVideoListeners() {
      if (this.userGestureAttached && typeof document !== "undefined" && this.onUserGesture) {
        try {
          document.removeEventListener?.("pointerdown", this.onUserGesture, true);
          document.removeEventListener?.("keydown", this.onUserGesture, true);
        } catch {
        }
      }
      this.userGestureAttached = false;
      this.onUserGesture = null;
      if (!this.stallVideoElement || !this.stallVideoListeners) {
        this.stallVideoElement = null;
        this.stallVideoListeners = null;
        this.stallVideoContextId = null;
        return;
      }
      const { onWaiting, onPause, onPlay } = this.stallVideoListeners;
      try {
        this.stallVideoElement.removeEventListener?.("waiting", onWaiting);
        this.stallVideoElement.removeEventListener?.("stalled", onWaiting);
        this.stallVideoElement.removeEventListener?.("pause", onPause);
        this.stallVideoElement.removeEventListener?.("play", onPlay);
      } catch {
      }
      this.stallVideoElement = null;
      this.stallVideoListeners = null;
      this.stallVideoContextId = null;
    }
    #attachStallVideoListeners(video) {
      if (!video) return;
      if (video !== this.stallVideoElement) {
        this.#detachStallVideoListeners();
        this.stallVideoContextId = this.playerRegistry.getPlayerByElement(video)?.contextId || null;
        this.stallPlayRejected = false;
        this.stalledSince = 0;
        this.stallLastTime = null;
        this.stallLastFrames = null;
        this.stallRecoveryAttempts = 0;
        this.stallPauseSince = 0;
      }
      if (!this.userGestureAttached && typeof document !== "undefined" && typeof document.addEventListener === "function") {
        this.onUserGesture = (event) => {
          const primaryVideo = this.#findPrimaryVideo();
          if (!this.#isUserPlaybackEvent(event, primaryVideo)) return;
          this.lastUserGestureAt = Date.now();
          this.stallPlayRejected = false;
          if (primaryVideo?.paused) {
            this.videoPauseOrigin = "user";
            this.videoPauseOrigins.set(primaryVideo, "user");
            this.playbackManager.markUserPaused(primaryVideo, true);
            this.stallPauseSince = this.lastUserGestureAt;
            this.stallRecoveryAttempts = 0;
          }
          if (this.postAdRecoveryMeta) this.postAdRecoveryMeta.playAttempted = false;
        };
        try {
          document.addEventListener("pointerdown", this.onUserGesture, true);
          document.addEventListener("keydown", this.onUserGesture, true);
          this.userGestureAttached = true;
        } catch {
          this.userGestureAttached = false;
          this.onUserGesture = null;
        }
      }
      if (video === this.stallVideoElement) return;
      this.stallVideoElement = video;
      this.stallVideoListeners = null;
      this.lastVideoWaitingAt = 0;
      this.videoPauseOrigin = "unknown";
      if (typeof video.addEventListener !== "function") return;
      const onWaiting = () => {
        if (this.stallVideoElement !== video) return;
        this.lastVideoWaitingAt = Date.now();
      };
      const onPause = (event) => {
        if (this.stallVideoElement !== video) return;
        const pausedAt = Date.now();
        const deliveredCleanMedia = this.#hasCurrentVerifiedCleanHandoff(pausedAt, this.stallVideoContextId) || this.#hasRecentCleanHandoff(pausedAt, this.stallVideoContextId);
        const origin = this.#classifyPauseOrigin(video, this.stallVideoContextId, this.lastUserGestureAt, deliveredCleanMedia, pausedAt);
        this.videoPauseOrigin = origin;
        this.videoPauseOrigins.set(video, origin);
        if (origin === "user" || origin === "pip-control") {
          this.playbackManager.markUserPaused(video, true);
        }
        this.stallPauseSince = pausedAt;
        this.stalledSince = 0;
        this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
        this.stallLastFrames = this.#getDecodedFrameCount(video);
        this.logger.debug("Engine", "Player pause classified for bounded recovery", {
          pauseOrigin: this.videoPauseOrigin,
          recentUserGesture: origin === "user",
          deliveredCleanMedia,
          eventTrusted: event?.isTrusted === true,
          callerAttribution: this.#getPauseCallerAttribution(video, pausedAt, this.stallVideoContextId),
          recoveryRequestCorrelation: this.#getRecoveryPlayCorrelation(video, pausedAt),
          playerId: this.playerRegistry.getPlayerByElement(video)?.id || null,
          contextId: this.stallVideoContextId,
          currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
          readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
          networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
          decodedFrames: this.#getDecodedFrameCount(video),
          bufferAheadSeconds: this.#getBufferAheadSeconds(this.stallVideoContextId)
        });
      };
      const onPlay = () => {
        if (this.stallVideoElement !== video) return;
        this.videoPauseOrigin = "unknown";
        this.videoPauseOrigins.delete(video);
        this.playbackManager.markUserPaused(video, false);
        this.stallPauseSince = 0;
      };
      this.stallVideoListeners = { onWaiting, onPause, onPlay };
      try {
        video.addEventListener("waiting", onWaiting);
        video.addEventListener("stalled", onWaiting);
        video.addEventListener("pause", onPause);
        video.addEventListener("play", onPlay);
      } catch {
      }
    }
    #syncStallGuard(isAdActive) {
      if (!isAdActive) {
        if (this.stallTimer !== null) {
          clearInterval(this.stallTimer);
          this.stallTimer = null;
        }
        this.#detachStallVideoListeners();
        this.stallGuardGeneration += 1;
        this.stalledSince = 0;
        this.stallLastTime = null;
        this.stallLastFrames = null;
        this.stallRecoveryAttempts = 0;
        this.stallPauseSince = 0;
        return;
      }
      if (this.stallTimer !== null || typeof document === "undefined") return;
      const generation = this.stallGuardGeneration;
      this.stallTimer = setInterval(() => {
        if (this.stallGuardGeneration !== generation || typeof document === "undefined" || !this.status.isAdActive) return;
        const video = this.#findPrimaryVideo();
        if (!video) {
          this.#detachStallVideoListeners();
          this.stalledSince = 0;
          return;
        }
        this.#attachStallVideoListeners(video);
        this.stallVideoContextId = this.playerRegistry.getPlayerByElement(video)?.contextId || null;
        if (this.#hasActivePostAdOwnerForVideo(video)) {
          return;
        }
        if (video.seeking || video.error) {
          this.stalledSince = 0;
          this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
          this.stallLastFrames = this.#getDecodedFrameCount(video);
          return;
        }
        const now = Date.now();
        if (video.paused) {
          this.stalledSince = 0;
          this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
          this.stallLastFrames = this.#getDecodedFrameCount(video);
          const autoPauseDuration = this.videoPauseOrigin === "unattributed-after-clean-handoff" && this.stallPauseSince > 0 ? now - this.stallPauseSince : 0;
          if (autoPauseDuration < STALL_AUTO_PAUSE_RESUME_DELAY_MS || !this.#hasCurrentVerifiedCleanHandoff(now, this.stallVideoContextId) || this.stallRecoveryAttempts >= STALL_MAX_RECOVERY_ATTEMPTS || now - this.lastNudgeAt < (this.stallRecoveryAttempts > 0 ? STALL_RETRY_COOLDOWN_MS : 0) || Number(video.readyState || 0) < 2 && this.#getDisjointTimelineGap(video)) {
            return;
          }
          if (this.stallRecoveryAttempts === 0 && this.stallPlayRejected) this.stallPlayRejected = false;
          else if (this.stallPlayRejected && this.stallRecoveryAttempts >= 1) {
            this.stallPlayRejected = false;
          }
          this.stallRecoveryAttempts += 1;
          this.lastNudgeAt = now;
          const playRequested = this.#requestVideoPlay(video, "automatic-ad-handoff-pause", { allowPaused: true });
          this.logger.debug("Engine", "Attempted bounded resume after automatic pause during verified clean handoff", {
            channel: this.currentChannel,
            playRequested,
            attempt: this.stallRecoveryAttempts
          });
          return;
        }
        const currentTime = Number(video.currentTime);
        const currentFrames = this.#getDecodedFrameCount(video);
        if (!Number.isFinite(currentTime) || currentTime < 0) {
          this.stalledSince = 0;
          this.stallLastTime = null;
          this.stallLastFrames = currentFrames;
          return;
        }
        const timeAdvanced = this.stallLastTime !== null && currentTime - this.stallLastTime >= 0.05;
        const framesAvailable = currentFrames !== null && this.stallLastFrames !== null;
        const framesAdvanced = framesAvailable && currentFrames > this.stallLastFrames;
        const playbackAdvanced = framesAvailable ? timeAdvanced && framesAdvanced : timeAdvanced;
        this.stallLastTime = currentTime;
        this.stallLastFrames = currentFrames;
        if (playbackAdvanced) {
          this.stalledSince = 0;
          this.stallRecoveryAttempts = 0;
          this.stallPlayRejected = false;
          this.stallPauseSince = 0;
          const wdKey2 = this.#getWatchdogContextKey(this.stallVideoContextId);
          if (wdKey2) {
            const hasUnresolvedGap = Boolean(this.#getDisjointTimelineGap(video));
            this.recoveryManager.recordHealthyProgress({
              contextId: wdKey2,
              channelEpoch: this.channelEpoch,
              timelineCompatible: !hasUnresolvedGap,
              playerValid: !video.error && video.networkState !== 3,
              now
            });
            this.#syncWatchdogStatus();
          }
          return;
        }
        if (this.stalledSince === 0) {
          this.stalledSince = now;
          return;
        }
        const isStrict = this.status.activeStage === "stage-3-strict";
        const frozenDecodedFrame = video.readyState > 2 && framesAvailable && !framesAdvanced;
        const stallThresholdMs = frozenDecodedFrame ? 2e3 : isStrict ? 1e3 : 1500;
        const nudgeCooldownMs = isStrict ? 2200 : 3500;
        const recoveryCooldownMs = this.stallRecoveryAttempts > 0 ? STALL_RETRY_COOLDOWN_MS : nudgeCooldownMs;
        if (now - this.stalledSince <= stallThresholdMs || this.stallRecoveryAttempts >= STALL_MAX_RECOVERY_ATTEMPTS || now - this.lastNudgeAt < recoveryCooldownMs) {
          return;
        }
        const wdKey = this.#getWatchdogContextKey(this.stallVideoContextId);
        const safeModeNow = wdKey ? this.recoveryManager.isSafeModeActive(wdKey, this.channelEpoch) : false;
        const bufferAhead = this.#getBufferAheadSeconds(this.stallVideoContextId);
        if (wdKey && (frozenDecodedFrame || this.stallRecoveryAttempts >= 1 || bufferAhead !== null && bufferAhead >= 0.25 && video.readyState >= 3)) {
          const wdSignal = this.recoveryManager.recordWatchdogSignal({
            contextId: wdKey,
            channelEpoch: this.channelEpoch,
            trigger: "decoder-stall",
            recoveryOwner: "stall-guard",
            action: frozenDecodedFrame ? "decoder-frame-freeze" : "stall-detected",
            now
          });
          this.#syncWatchdogStatus();
          if (wdSignal.activatedSafeMode) {
            this.logger.warn("Engine", "Automatic Safe Mode activated after repeated stall/decoder fault", {
              channel: this.currentChannel,
              contextId: this.stallVideoContextId,
              reason: wdSignal.safeModeReason,
              bufferAheadSeconds: bufferAhead,
              readyState: video.readyState ?? null
            });
          }
        }
        if (safeModeNow && this.stallRecoveryAttempts >= 1) {
          return;
        }
        const nudged = this.#nudgeVideoToLiveBuffer(video, "stall-recovery");
        const resynced = !nudged && this.#tryRecoverDisjointTimelineBuffer(video, "stall-guard");
        if (nudged || resynced || bufferAhead !== null && bufferAhead > 0.1) {
          if (this.stallPlayRejected) this.stallPlayRejected = false;
          this.stallRecoveryAttempts += 1;
          this.lastNudgeAt = now;
          this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
          this.stallLastFrames = this.#getDecodedFrameCount(video);
          const playRequested = this.#requestVideoPlay(video, "stall-recovery");
          this.logger.debug("Engine", "Attempted bounded stalled playback recovery during ad break", {
            nudged,
            resynced,
            bufferAhead,
            playRequested,
            attempt: this.stallRecoveryAttempts
          });
        }
      }, 1e3);
    }
    #setBoundedMapEntry(map, key, value, max = 64) {
      if (!map) return;
      if (!map.has(key) && map.size >= max) {
        const oldest = map.keys().next().value;
        if (oldest !== void 0) map.delete(oldest);
      }
      map.set(key, value);
    }
    #addBoundedSetEntry(set, value, max = 500) {
      if (!set) return;
      if (!set.has(value) && set.size >= max) {
        const oldest = set.values().next().value;
        if (oldest !== void 0) set.delete(oldest);
      }
      set.add(value);
    }
    #clearVerifiedPtsCacheForProfile(channel, epoch, profileId) {
      if (!channel || epoch == null || !profileId) return;
      const prefix = `${channel}|${epoch}|${profileId}|`;
      for (const key of [...this.verifiedPtsProfileCache.keys()]) {
        if (key.startsWith(prefix)) {
          this.verifiedPtsProfileCache.delete(key);
        }
      }
      this.mp4InitInfoCache.clear();
    }
    #recordAndCheckCleanHandoffProgress(contextId, { channel, epoch, profileId, cleanMediaUrl, video, now = Date.now() } = {}) {
      if (!video || !cleanMediaUrl || video.isConnected === false) return { stalled: false };
      const slotKey = contextId || "__legacy__";
      const entry = this.playerRegistry?.getPlayerByElement?.(video);
      if (entry?.userPaused === true || entry?.classification === "pbp-side") return { stalled: false };
      if (video.paused || video.seeking || video.error) return { stalled: false };
      const curTime = Number(video.currentTime);
      if (!Number.isFinite(curTime) || curTime < 0) return { stalled: false };
      const readyState = Number(video.readyState || 0);
      if (readyState < 1) return { stalled: false };
      const curFrames = this.#getDecodedFrameCount(video);
      const handoffKey = `${channel || ""}|${epoch}|${profileId || ""}|${normalizePlaylistIdentity(cleanMediaUrl)}`;
      const prev = this.handoffProgressByContext.get(slotKey);
      if (!prev || prev.handoffKey !== handoffKey || prev.video !== video) {
        if (this.handoffProgressByContext.size >= 32) {
          this.handoffProgressByContext.delete(this.handoffProgressByContext.keys().next().value);
        }
        this.handoffProgressByContext.set(slotKey, {
          handoffKey,
          profileId: profileId || null,
          cleanMediaUrl,
          video,
          baselineTime: curTime,
          baselineFrames: curFrames,
          firstDeliveredAt: now,
          lastDeliveredAt: now,
          deliveries: 1,
          noProgressDeliveries: 0
        });
        return { stalled: false, deliveries: 1, noProgressDeliveries: 0 };
      }
      prev.deliveries += 1;
      prev.lastDeliveredAt = now;
      const timeAdvanced = curTime > prev.baselineTime + 0.05;
      const framesAvailable = curFrames !== null && prev.baselineFrames !== null;
      const framesAdvanced = framesAvailable ? curFrames > prev.baselineFrames : true;
      if (timeAdvanced && framesAdvanced) {
        prev.baselineTime = curTime;
        prev.baselineFrames = curFrames;
        prev.firstDeliveredAt = now;
        prev.noProgressDeliveries = 0;
        return { stalled: false, progressed: true, deliveries: prev.deliveries, noProgressDeliveries: 0 };
      }
      prev.noProgressDeliveries += 1;
      const elapsedMs = Math.max(0, now - prev.firstDeliveredAt);
      const stalled = prev.noProgressDeliveries >= 2 && elapsedMs >= 3500;
      return {
        stalled,
        deliveries: prev.deliveries,
        noProgressDeliveries: prev.noProgressDeliveries,
        elapsedMs,
        currentTime: Number(curTime.toFixed(6)),
        decodedFrames: curFrames
      };
    }
    #hasCurrentVerifiedCleanHandoff(now = Date.now(), contextId = null) {
      const handoff = contextId ? this.#getVerifiedHandoff(contextId) : this.verifiedCleanMediaHandoff;
      const cfg = this.configStore.get();
      const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      let cleanUrlValid = false;
      try {
        const cleanUrl = new URL(handoff?.cleanMediaUrl);
        cleanUrlValid = cleanUrl.protocol === "https:" || cleanUrl.protocol === "http:";
      } catch {
        cleanUrlValid = false;
      }
      if (!handoff || handoff.deliveryConfirmed !== true || !cfg.enabled || handoff.expiresAt <= now || !cleanUrlValid || handoff.channel !== this.currentChannel || handoff.epoch !== this.channelEpoch || handoff.primaryPlaylistKey == null || handoff.configKey !== configKey || !(handoff.acquisitionId || handoff.verifiedAcquisitionId)) return false;
      return handoff.acquisitionId == null || handoff.acquisitionId === this.establishedMasterAcquisitionId;
    }
    #hasRecentCleanHandoff(now = Date.now(), contextId = null, windowMs = 15e3) {
      const key = contextId || "__legacy__";
      const ts = this.lastDeliveredCleanHandoffAtByContext?.has(key) ? this.lastDeliveredCleanHandoffAtByContext.get(key) : this.lastDeliveredCleanHandoffAtByContext?.get("__legacy__");
      return typeof ts === "number" && Number.isFinite(ts) && now >= ts && now - ts <= windowMs;
    }
    async #fetchMp4InitTrackInfo(initMapUrl, signal) {
      if (!initMapUrl) return { status: "missing-fmp4-timescale", trackInfo: null };
      if (this.mp4InitInfoCache.has(initMapUrl)) {
        const cachedInit = this.mp4InitInfoCache.get(initMapUrl);
        if (cachedInit && typeof cachedInit === "object" && cachedInit.expiresAt > Date.now() && cachedInit.info) {
          return { status: "ok", trackInfo: cachedInit.info };
        }
        this.mp4InitInfoCache.delete(initMapUrl);
      }
      const controller = new AbortController();
      let timer = null;
      const onAbort = () => controller.abort();
      if (signal?.aborted) return { status: "aborted", trackInfo: null };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("init-probe-timeout"));
          }, 250);
        });
        const res = await Promise.race([
          this.nativeFetch(initMapUrl, {
            method: "GET",
            credentials: "omit",
            headers: { Range: "bytes=0-16383" },
            signal: controller.signal
          }),
          timeoutPromise
        ]);
        if (!res?.ok) {
          if (res?.status === 403 || res?.status === 405 || res?.status === 416) {
            return { status: "range-rejected", trackInfo: null };
          }
          return { status: "http-error", trackInfo: null };
        }
        if (typeof res.arrayBuffer !== "function") return { status: "parse-failed", trackInfo: null };
        const buf = await Promise.race([res.arrayBuffer(), timeoutPromise]);
        const info = extractMp4TrackInfo(buf);
        if (!info.tracks.length) return { status: "missing-fmp4-timescale", trackInfo: null };
        if (this.mp4InitInfoCache.size >= 64) {
          const oldest = this.mp4InitInfoCache.keys().next().value;
          if (oldest !== void 0) this.mp4InitInfoCache.delete(oldest);
        }
        this.mp4InitInfoCache.set(initMapUrl, { expiresAt: Date.now() + 6e4, info });
        return { status: "ok", trackInfo: info };
      } catch (err) {
        if (err?.message === "init-probe-timeout") return { status: "timeout", trackInfo: null };
        if (signal?.aborted || err?.name === "AbortError") return { status: "aborted", trackInfo: null };
        return { status: "cors-or-network", trackInfo: null };
      } finally {
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
      }
    }
    async #probeSegmentPtsSeconds(segmentUrl, containerExt, initMapUrl, signal) {
      if (!segmentUrl) return { status: "parse-failed", timestamps: null };
      const ext = String(containerExt || "").toLowerCase();
      if (ext !== "ts" && ext !== "m4s" && ext !== "mp4" && ext !== "fmp4") {
        return { status: "unsupported-container", timestamps: null };
      }
      const cacheKey = `${this.channelEpoch}|${segmentUrl}|${initMapUrl || ""}`;
      const cachedPts = this.ptsProbeCache.get(cacheKey);
      if (cachedPts) {
        if (cachedPts.expiresAt > Date.now()) {
          return { status: "ok", timestamps: cachedPts.timestamps, cached: true };
        }
        this.ptsProbeCache.delete(cacheKey);
      }
      let trackInfo = null;
      if (ext !== "ts") {
        if (!initMapUrl) return { status: "missing-fmp4-timescale", timestamps: null };
        const initRes = await this.#fetchMp4InitTrackInfo(initMapUrl, signal);
        if (initRes.status !== "ok" || !initRes.trackInfo) {
          return { status: initRes.status, timestamps: null };
        }
        trackInfo = initRes.trackInfo;
      }
      const controller = new AbortController();
      let timer = null;
      const onAbort = () => controller.abort();
      if (signal?.aborted) return { status: "aborted", timestamps: null };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("pts-probe-timeout"));
          }, 250);
        });
        const res = await Promise.race([
          this.nativeFetch(segmentUrl, {
            method: "GET",
            credentials: "omit",
            headers: { Range: "bytes=0-32767" },
            signal: controller.signal
          }),
          timeoutPromise
        ]);
        if (!res?.ok) {
          if (res?.status === 403 || res?.status === 405 || res?.status === 416) {
            return { status: "range-rejected", timestamps: null };
          }
          return { status: "http-error", timestamps: null };
        }
        let buf;
        const maxProbeBytes = 32768;
        if (typeof res.body?.getReader === "function") {
          const reader = res.body.getReader();
          const chunks = [];
          let total = 0;
          try {
            while (total < maxProbeBytes) {
              const { done, value } = await Promise.race([reader.read(), timeoutPromise]);
              if (done || !value) break;
              const view = value instanceof Uint8Array ? value : new Uint8Array(value);
              const slice = total + view.byteLength > maxProbeBytes ? view.subarray(0, maxProbeBytes - total) : view;
              chunks.push(slice);
              total += slice.byteLength;
            }
          } finally {
            try {
              void reader.cancel();
            } catch {
            }
          }
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          buf = merged.buffer;
        } else if (typeof res.arrayBuffer === "function") {
          buf = await Promise.race([res.arrayBuffer(), timeoutPromise]);
        } else {
          return { status: "parse-failed", timestamps: null };
        }
        const timestamps = extractMediaTimestamps(buf, ext, { trackInfo });
        const hasAny = timestamps.videoPtsSeconds !== null || timestamps.audioPtsSeconds !== null || timestamps.firstPtsSeconds !== null;
        if (!hasAny) return { status: "parse-failed", timestamps: null };
        if (this.ptsProbeCache.size >= 128) {
          const oldest = this.ptsProbeCache.keys().next().value;
          if (oldest !== void 0) this.ptsProbeCache.delete(oldest);
        }
        this.ptsProbeCache.set(cacheKey, { expiresAt: Date.now() + 6e4, timestamps });
        return { status: "ok", timestamps, cached: false };
      } catch (err) {
        if (err?.message === "pts-probe-timeout") return { status: "timeout", timestamps: null };
        if (signal?.aborted || err?.name === "AbortError") return { status: "aborted", timestamps: null };
        return { status: "cors-or-network", timestamps: null };
      } finally {
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
      }
    }
    async #probeCrossProfilePtsCompatibility(primaryUrl, parsedPrimary, cleanUrl, parsedClean, signal, { channel = null, epoch = null, profileId = null, contextId = null } = {}) {
      const pIdx = parsedPrimary?.segments?.findIndex((s) => !s.isAd) ?? -1;
      const primaryIndex = pIdx >= 0 ? pIdx : 0;
      const pSeg = parsedPrimary?.segments?.[primaryIndex] || null;
      const cSeg = parsedClean?.segments?.[0] || null;
      if (!pSeg?.uri || !cSeg?.uri) return { status: "unknown", reason: "missing-segment-uri" };
      const pResolved = resolveManifestUri(pSeg.uri, primaryUrl);
      const cResolved = resolveManifestUri(cSeg.uri, cleanUrl);
      const pExt = getSegmentContainerExt(pResolved);
      const cExt = getSegmentContainerExt(cResolved);
      if (!pExt || !cExt || pExt !== cExt && !(pExt === "m4s" && cExt === "mp4") && !(pExt === "mp4" && cExt === "m4s")) {
        return { status: "unknown", reason: "unsupported-or-mixed-container" };
      }
      const pMapTag = pExt === "ts" ? null : getEffectiveSegmentTag(parsedPrimary, primaryIndex, "#EXT-X-MAP:");
      const cMapTag = cExt === "ts" ? null : getEffectiveSegmentTag(parsedClean, 0, "#EXT-X-MAP:");
      const pInitUrl = pMapTag ? extractMapInfo(pMapTag, primaryUrl)?.uri || null : null;
      const cInitUrl = cMapTag ? extractMapInfo(cMapTag, cleanUrl)?.uri || null : null;
      const pDisc = parsedPrimary?.discontinuitySequence ?? "x";
      const cDisc = parsedClean?.discontinuitySequence ?? "x";
      const profileKey = channel && epoch !== null && profileId ? `${channel}|${epoch}|${profileId}|ctx:${contextId || "legacy"}|pD:${pDisc}|cD:${cDisc}|pE:${pExt}|cE:${cExt}|pI:${pInitUrl || ""}|cI:${cInitUrl || ""}|${normalizePlaylistIdentity(primaryUrl)}|${normalizePlaylistIdentity(cleanUrl)}` : null;
      if (profileKey) {
        const cached = this.verifiedPtsProfileCache.get(profileKey);
        if (cached && cached.expiresAt > Date.now()) {
          return { status: "compatible", verification: "cached-profile-verified", ...cached.meta };
        }
        if (cached) this.verifiedPtsProfileCache.delete(profileKey);
      }
      const [pProbe, cProbe] = await Promise.all([
        this.#probeSegmentPtsSeconds(pResolved, pExt, pInitUrl, signal),
        this.#probeSegmentPtsSeconds(cResolved, cExt, cInitUrl, signal)
      ]);
      if (pProbe.status === "aborted" || cProbe.status === "aborted") {
        return { status: "unknown", reason: "stale-pts-probe-discarded" };
      }
      if (pProbe.status === "ok" && cProbe.status === "parse-failed") {
        return { status: "incompatible", reason: "candidate-segment-timestamp-unreadable" };
      }
      if (pProbe.status !== "ok" || cProbe.status !== "ok") {
        return {
          status: "unknown",
          reason: cProbe.status !== "ok" ? cProbe.status : pProbe.status,
          primaryProbeStatus: pProbe.status,
          cleanProbeStatus: cProbe.status
        };
      }
      const pt = pProbe.timestamps;
      const ct = cProbe.timestamps;
      let trackKind = null;
      let primaryPtsSec = null;
      let cleanPtsSec = null;
      if (pt.videoPtsSeconds !== null && ct.videoPtsSeconds !== null) {
        trackKind = "video";
        primaryPtsSec = pt.videoPtsSeconds;
        cleanPtsSec = ct.videoPtsSeconds;
      } else if (pt.audioPtsSeconds !== null && ct.audioPtsSeconds !== null) {
        trackKind = "audio";
        primaryPtsSec = pt.audioPtsSeconds;
        cleanPtsSec = ct.audioPtsSeconds;
      } else {
        return { status: "unknown", reason: "mismatched-audio-video-tracks" };
      }
      const deltaInfo = pExt === "ts" ? computeMpegTsTimestampDeltaSeconds(primaryPtsSec, cleanPtsSec) : { deltaSeconds: Math.abs(cleanPtsSec - primaryPtsSec), wrapped: false };
      const ptsDeltaSeconds = Number(deltaInfo.deltaSeconds.toFixed(3));
      if (!Number.isFinite(ptsDeltaSeconds) || ptsDeltaSeconds > MAX_SAFE_TIMELINE_JUMP_SECONDS) {
        if (profileKey) this.verifiedPtsProfileCache.delete(profileKey);
        return {
          status: "incompatible",
          reason: "segment-pts-epoch-mismatch",
          trackKind,
          wrapped: deltaInfo.wrapped,
          primaryPtsSec: Number(primaryPtsSec.toFixed(3)),
          cleanPtsSec: Number(cleanPtsSec.toFixed(3)),
          ptsDeltaSeconds
        };
      }
      let audioDeltaSeconds = null;
      if (trackKind === "video" && pt.audioPtsSeconds !== null && ct.audioPtsSeconds !== null) {
        const audioDeltaInfo = pExt === "ts" ? computeMpegTsTimestampDeltaSeconds(pt.audioPtsSeconds, ct.audioPtsSeconds) : { deltaSeconds: Math.abs(ct.audioPtsSeconds - pt.audioPtsSeconds), wrapped: false };
        audioDeltaSeconds = Number(audioDeltaInfo.deltaSeconds.toFixed(3));
        if (!Number.isFinite(audioDeltaSeconds) || audioDeltaSeconds > MAX_SAFE_TIMELINE_JUMP_SECONDS) {
          if (profileKey) this.verifiedPtsProfileCache.delete(profileKey);
          return {
            status: "incompatible",
            reason: "audio-pts-epoch-mismatch",
            trackKind: "audio",
            wrapped: audioDeltaInfo.wrapped,
            primaryPtsSec: Number(pt.audioPtsSeconds.toFixed(3)),
            cleanPtsSec: Number(ct.audioPtsSeconds.toFixed(3)),
            ptsDeltaSeconds: audioDeltaSeconds
          };
        }
      }
      const meta = {
        trackKind,
        wrapped: deltaInfo.wrapped,
        primaryPtsSec: Number(primaryPtsSec.toFixed(3)),
        cleanPtsSec: Number(cleanPtsSec.toFixed(3)),
        ptsDeltaSeconds,
        ...audioDeltaSeconds !== null ? { audioDeltaSeconds } : {}
      };
      if (profileKey) {
        if (this.verifiedPtsProfileCache.size >= 64) {
          this.verifiedPtsProfileCache.delete(this.verifiedPtsProfileCache.keys().next().value);
        }
        this.verifiedPtsProfileCache.set(profileKey, { expiresAt: Date.now() + 2e4, meta });
      }
      return { status: "compatible", verification: "binary-pts-verified", ...meta };
    }
    #findPrimaryVideo(requirePlayerContainer = false, contextId = null) {
      if (typeof document === "undefined") return null;
      if (contextId) {
        const context = this.mediaContexts.getContext(contextId);
        if (!context) return null;
        const boundVideos = [];
        for (const playerId of context.playerIds) {
          const entry = this.playerRegistry.getPlayer(playerId);
          if (!entry) continue;
          let element = entry.element;
          try {
            if (element?.isConnected === false && entry.containerElement?.isConnected !== false) {
              const replacement = entry.containerElement?.querySelector?.("video");
              if (replacement && this.playerRegistry.replaceElement(playerId, replacement)) element = replacement;
            }
            if (element && element.isConnected !== false && !element.dataset?.taIgnore && element.getAttribute?.("aria-hidden") !== "true") {
              boundVideos.push(element);
            }
          } catch {
          }
        }
        if (boundVideos.length === 0) return null;
        const primary = boundVideos.reduce((best, video) => {
          const area = (element) => {
            const rect = element.getBoundingClientRect?.();
            return rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
          };
          return area(video) > area(best) ? video : best;
        });
        this.playbackManager.evaluateVideo(primary);
        return primary;
      }
      const hasPlayerContainer = requirePlayerContainer || Boolean(document.querySelector?.('[data-a-target="video-player"], .video-player'));
      if (typeof document.querySelectorAll === "function") {
        const videos = Array.from(document.querySelectorAll("video")).filter((v) => {
          if (!v) return false;
          if (v.dataset?.taIgnore || v.getAttribute?.("aria-hidden") === "true") return false;
          return true;
        });
        if (videos.length > 0) {
          const playerVideos = videos.filter(
            (v) => v.closest?.('[data-a-target="video-player"], .video-player')
          );
          const playerVideo = playerVideos.length > 1 ? playerVideos.reduce((best, video) => {
            const area = (element) => {
              const rect = element.getBoundingClientRect?.();
              if (!rect || element.isConnected === false) return 0;
              return Math.max(0, rect.width) * Math.max(0, rect.height);
            };
            return area(video) > area(best) ? video : best;
          }) : playerVideos[0];
          if (playerVideo) {
            this.playbackManager.evaluateVideo(playerVideo);
            return playerVideo;
          }
          if (hasPlayerContainer) return null;
          const activeVideo = videos.find(
            (v) => !v.paused || v.readyState > 0 || v.buffered && v.buffered.length > 0
          );
          if (activeVideo) {
            this.playbackManager.evaluateVideo(activeVideo);
            return activeVideo;
          }
          return null;
        }
      }
      const fallback = document.querySelector?.("video") ?? null;
      if (!fallback) return null;
      if (hasPlayerContainer && typeof fallback.closest === "function") {
        if (!fallback.closest('[data-a-target="video-player"], .video-player')) return null;
      }
      this.playbackManager.evaluateVideo(fallback);
      return fallback;
    }
    getPrimaryVideoForContext(contextId) {
      return this.#findPrimaryVideo(false, contextId);
    }
    #getVideoSourceKey(video) {
      if (!video) return "";
      return String(video.currentSrc || video.src || "");
    }
    #detachRecoveryVideoListeners(meta) {
      if (!meta) return;
      if (meta.videoElement) {
        try {
          if (meta.onSeekEvent) {
            meta.videoElement.removeEventListener?.("seeking", meta.onSeekEvent);
            meta.videoElement.removeEventListener?.("seeked", meta.onSeekEvent);
          }
          if (meta.onPauseEvent) meta.videoElement.removeEventListener?.("pause", meta.onPauseEvent);
          if (meta.onPlayEvent) meta.videoElement.removeEventListener?.("play", meta.onPlayEvent);
        } catch {
        }
      }
      meta.onSeekEvent = null;
      meta.onPauseEvent = null;
      meta.onPlayEvent = null;
      if (meta.onUserGesture && typeof document !== "undefined") {
        try {
          document.removeEventListener?.("pointerdown", meta.onUserGesture, true);
          document.removeEventListener?.("keydown", meta.onUserGesture, true);
        } catch {
        }
      }
      meta.onUserGesture = null;
    }
    #attachRecoveryVideoListeners(meta, video) {
      this.#detachRecoveryVideoListeners(meta);
      if (!video || typeof video.addEventListener !== "function") return;
      const onSeekEvent = () => {
        if (!this.#isRecoveryMetaCurrent(meta)) return;
        const curTime = Number(video.currentTime || 0);
        meta.baselineTime = curTime;
        meta.lastObservedTime = curTime;
        meta.ignoreNextDelta = true;
      };
      const onPauseEvent = (event) => {
        if (!this.#isRecoveryMetaCurrent(meta)) return;
        const now = Date.now();
        const deliveredCleanMedia = this.#hasCurrentVerifiedCleanHandoff(now, meta.contextId) || this.#hasRecentCleanHandoff(now, meta.contextId);
        const context = meta.contextId ? this.mediaContexts.getContext(meta.contextId) : null;
        const origin = this.#classifyPauseOrigin(
          video,
          meta.contextId,
          meta.lastUserGestureAt,
          deliveredCleanMedia && (!context || context.adState?.isAdActive !== true),
          now
        );
        meta.pauseOrigin = origin;
        this.videoPauseOrigins.set(video, origin);
        if (origin === "user" || origin === "pip-control") {
          this.playbackManager.markUserPaused(video, true);
        }
        meta.pauseStartedAt = now;
        meta.autoPauseResumeEligible = origin === "unattributed-after-clean-handoff" && deliveredCleanMedia || origin === "unattributed-after-clean-progress";
        this.logger.debug("Engine", "Player pause classified during post-ad recovery", {
          channel: meta.channel,
          contextId: meta.contextId,
          pauseOrigin: meta.pauseOrigin,
          recentUserGesture: origin === "user",
          eventTrusted: event?.isTrusted === true,
          deliveredCleanMedia,
          callerAttribution: this.#getPauseCallerAttribution(video, now, meta.contextId),
          contextAdActive: context?.adState?.isAdActive ?? null,
          recoveryRequestCorrelation: this.#getRecoveryPlayCorrelation(video, now),
          playerId: this.playerRegistry.getPlayerByElement(video)?.id || null,
          currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
          readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
          networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
          decodedFrames: this.#getDecodedFrameCount(video),
          bufferAheadSeconds: this.#getBufferAheadSeconds(meta.contextId)
        });
      };
      const onPlayEvent = () => {
        if (!this.#isRecoveryMetaCurrent(meta)) return;
        this.videoPauseOrigins.delete(video);
        this.playbackManager.markUserPaused(video, false);
        meta.pauseOrigin = "unknown";
        meta.autoPauseResumeEligible = false;
      };
      meta.onSeekEvent = onSeekEvent;
      meta.onPauseEvent = onPauseEvent;
      meta.onPlayEvent = onPlayEvent;
      try {
        video.addEventListener("seeking", onSeekEvent);
        video.addEventListener("seeked", onSeekEvent);
        video.addEventListener("pause", onPauseEvent);
        video.addEventListener("play", onPlayEvent);
      } catch {
      }
      if (typeof document?.addEventListener === "function" && !meta.onUserGesture) {
        meta.onUserGesture = (event) => {
          if (!this.#isUserPlaybackEvent(event, video)) return;
          meta.lastUserGestureAt = Date.now();
          this.lastUserGestureAt = meta.lastUserGestureAt;
          if (video.paused) {
            meta.pauseOrigin = "user";
            this.videoPauseOrigins.set(video, "user");
            this.playbackManager.markUserPaused(video, true);
            meta.autoPauseResumeEligible = false;
          }
        };
        try {
          document.addEventListener("pointerdown", meta.onUserGesture, true);
          document.addEventListener("keydown", meta.onUserGesture, true);
        } catch {
          meta.onUserGesture = null;
        }
      }
    }
    #isRecoveryMetaCurrent(meta) {
      return meta?.contextId ? this.postAdRecoveryMetaByContext.get(meta.contextId) === meta : this.postAdRecoveryMeta === meta && this.recoveryGeneration === meta.generation;
    }
    #stopPostAdRecovery(nextState = "idle", extraPatch = {}, targetContextId = null) {
      const wasSafeModeActive = this.status.safeModeActive;
      const endSucceeded = nextState === "stable" || nextState === "stability-monitoring";
      const endCancelled = nextState === "cancelled" || nextState === "skipped-paused";
      if (targetContextId) {
        const tokenKey = this.recoveryContextKeysByMediaContext.get(targetContextId) || targetContextId;
        const token = this.recoveryTokens.get(tokenKey);
        if (token) {
          this.recoveryManager.endAttempt(token, {
            succeeded: endSucceeded,
            cancelled: endCancelled
          });
          this.recoveryTokens.delete(tokenKey);
          this.#syncWatchdogStatus();
          if (!wasSafeModeActive && this.status.safeModeActive) {
            this.logger.warn("Engine", "Automatic Safe Mode activated after repeated recovery failure", {
              contextId: targetContextId,
              recoveryContextId: tokenKey,
              reason: this.status.safeModeReason,
              trigger: this.status.watchdogTrigger,
              outcome: nextState
            });
          }
        }
        this.recoveryContextKeysByMediaContext.delete(targetContextId);
      } else if (this.recoveryTokens.size > 0) {
        for (const [ctxId, token] of [...this.recoveryTokens.entries()]) {
          this.recoveryManager.endAttempt(token, {
            succeeded: endSucceeded,
            cancelled: endCancelled
          });
          this.recoveryTokens.delete(ctxId);
        }
        this.#syncWatchdogStatus();
        if (!wasSafeModeActive && this.status.safeModeActive) {
          this.logger.warn("Engine", "Automatic Safe Mode activated after repeated recovery failure", {
            contextId: null,
            reason: this.status.safeModeReason,
            trigger: this.status.watchdogTrigger,
            outcome: nextState
          });
        }
      }
      if (targetContextId) {
        const timer = this.postAdRecoveryTimersByContext.get(targetContextId);
        if (timer !== void 0) clearInterval(timer);
        this.postAdRecoveryTimersByContext.delete(targetContextId);
        const meta = this.postAdRecoveryMetaByContext.get(targetContextId);
        this.#releaseRecoveryOwner(meta?.videoElement, "post-ad-recovery");
        this.#detachRecoveryVideoListeners(meta);
        this.postAdRecoveryMetaByContext.delete(targetContextId);
        if (this.postAdRecoveryMeta === meta) {
          this.postAdRecoveryMeta = null;
          this.postAdRecoveryTimer = null;
        }
        if (meta) this.#updateStatus({ recoveryState: nextState, ...extraPatch });
        return;
      }
      if (this.postAdRecoveryTimer !== null) {
        clearInterval(this.postAdRecoveryTimer);
        this.postAdRecoveryTimer = null;
      }
      this.#releaseRecoveryOwner(this.postAdRecoveryMeta?.videoElement, "post-ad-recovery");
      this.#detachRecoveryVideoListeners(this.postAdRecoveryMeta);
      this.recoveryGeneration += 1;
      this.postAdRecoveryMeta = null;
      this.#updateStatus({
        recoveryState: nextState,
        ...extraPatch
      });
    }
    #clearPostAdStabilityMonitor(contextId = null) {
      const key = contextId || "__legacy__";
      const monitor = this.postAdStabilityMonitors.get(key);
      if (!monitor) return;
      clearInterval(monitor.timer);
      this.#releaseRecoveryOwner(monitor.video, "stability-monitor");
      try {
        monitor.video?.removeEventListener?.("pause", monitor.onPause);
        monitor.video?.removeEventListener?.("play", monitor.onPlay);
      } catch {
      }
      if (typeof document !== "undefined" && monitor.onUserGesture) {
        try {
          document.removeEventListener?.("pointerdown", monitor.onUserGesture, true);
          document.removeEventListener?.("keydown", monitor.onUserGesture, true);
        } catch {
        }
      }
      this.postAdStabilityMonitors.delete(key);
    }
    #startPostAdStabilityMonitor(meta, video, { passiveOnly = false } = {}) {
      const key = meta.contextId || "__legacy__";
      this.#clearPostAdStabilityMonitor(meta.contextId);
      const monitor = {
        channel: meta.channel,
        epoch: meta.epoch,
        contextId: meta.contextId,
        recoveryContextId: meta.recoveryContextId,
        startedAt: Date.now(),
        video,
        sourceKey: this.#getVideoSourceKey(video),
        lastTime: Number(video.currentTime || 0),
        lastFrames: this.#getDecodedFrameCount(video),
        stalledPolls: 0,
        interruptionObserved: false,
        attempts: passiveOnly ? POST_AD_RECOVERY_MAX_ATTEMPTS : 0,
        pauseResumeAttempts: 0,
        pauseRetrySuppressed: passiveOnly,
        progressSincePauseResume: false,
        pauseRetrySuppressionLogged: false,
        lastAttemptAt: 0,
        pauseOrigin: null,
        pauseStartedAt: 0,
        lastUserGestureAt: Math.max(meta.lastUserGestureAt || 0, this.lastUserGestureAt || 0),
        pauseLogged: false,
        onPause: null,
        onPlay: null,
        onUserGesture: null,
        timer: null
      };
      monitor.onPlay = () => {
        if (this.postAdStabilityMonitors.get(key) !== monitor) return;
        this.videoPauseOrigins.delete(monitor.video);
        this.playbackManager.markUserPaused(monitor.video, false);
        monitor.pauseOrigin = null;
        monitor.pauseStartedAt = 0;
        monitor.pauseLogged = false;
      };
      monitor.onPause = (event) => {
        if (this.postAdStabilityMonitors.get(key) !== monitor) return;
        const now = Date.now();
        const context = monitor.contextId ? this.mediaContexts.getContext(monitor.contextId) : null;
        const deliveredCleanMedia = this.#hasCurrentVerifiedCleanHandoff(now, monitor.contextId) || this.#hasRecentCleanHandoff(now, monitor.contextId);
        const repeatedAfterRecovery = monitor.pauseResumeAttempts > 0 && !monitor.progressSincePauseResume;
        const classified = this.#classifyPauseOrigin(
          monitor.video,
          monitor.contextId,
          monitor.lastUserGestureAt,
          deliveredCleanMedia && (!context || context.adState?.isAdActive !== true),
          now
        );
        monitor.pauseOrigin = classified === "user" || classified === "pip-control" || classified === "background-preserved" ? classified : repeatedAfterRecovery ? "repeated-after-recovery-before-progress" : classified;
        if (monitor.pauseOrigin === "user" || monitor.pauseOrigin === "pip-control") {
          this.videoPauseOrigins.set(monitor.video, monitor.pauseOrigin);
          this.playbackManager.markUserPaused(monitor.video, true);
        } else if (monitor.pauseOrigin === "background-preserved" || monitor.pauseOrigin === "unknown-preserved") {
          this.videoPauseOrigins.set(monitor.video, monitor.pauseOrigin);
        }
        if (repeatedAfterRecovery) monitor.pauseRetrySuppressed = true;
        monitor.pauseStartedAt = now;
        monitor.interruptionObserved = true;
        monitor.pauseLogged = false;
        const pauseWdKey = monitor.recoveryContextId || this.#getWatchdogContextKey(monitor.contextId);
        if (pauseWdKey) {
          this.recoveryManager.recordPauseOrigin({
            contextId: pauseWdKey,
            channelEpoch: monitor.epoch,
            pauseOrigin: monitor.pauseOrigin,
            now
          });
          if (repeatedAfterRecovery || monitor.pauseOrigin === "unattributed-after-clean-progress" || monitor.pauseOrigin === "unattributed-after-clean-handoff") {
            this.recoveryManager.recordWatchdogSignal({
              contextId: pauseWdKey,
              channelEpoch: monitor.epoch,
              trigger: "repeated-auto-pause",
              pauseOrigin: monitor.pauseOrigin,
              recoveryOwner: "stability-monitor",
              action: repeatedAfterRecovery ? "pause-recurred" : "unattributed-auto-pause",
              forceSafeMode: repeatedAfterRecovery,
              now
            });
          }
          this.#syncWatchdogStatus();
        }
        this.logger.debug("Engine", "Post-ad pause observed after confirmed playback progress", {
          channel: monitor.channel,
          contextId: monitor.contextId,
          pauseOrigin: monitor.pauseOrigin,
          recentUserGesture: monitor.pauseOrigin === "user",
          eventTrusted: event?.isTrusted === true,
          callerAttribution: this.#getPauseCallerAttribution(monitor.video, now, monitor.contextId),
          recoveryRequestCorrelation: this.#getRecoveryPlayCorrelation(monitor.video, now),
          playerId: this.playerRegistry.getPlayerByElement(monitor.video)?.id || null,
          currentTime: Number.isFinite(Number(monitor.video?.currentTime)) ? Number(monitor.video.currentTime) : null,
          readyState: Number.isFinite(Number(monitor.video?.readyState)) ? Number(monitor.video.readyState) : null,
          networkState: Number.isFinite(Number(monitor.video?.networkState)) ? Number(monitor.video.networkState) : null,
          decodedFrames: this.#getDecodedFrameCount(monitor.video),
          bufferAheadSeconds: this.#getBufferAheadSeconds(monitor.contextId),
          aggregateAdActive: this.status.isAdActive,
          contextAdActive: context?.adState?.isAdActive ?? null
        });
      };
      try {
        video?.addEventListener?.("pause", monitor.onPause);
        video?.addEventListener?.("play", monitor.onPlay);
      } catch {
      }
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        monitor.onUserGesture = (event) => {
          if (!this.#isUserPlaybackEvent(event, monitor.video)) return;
          monitor.lastUserGestureAt = Date.now();
          this.lastUserGestureAt = monitor.lastUserGestureAt;
        };
        try {
          document.addEventListener("pointerdown", monitor.onUserGesture, true);
          document.addEventListener("keydown", monitor.onUserGesture, true);
        } catch {
          monitor.onUserGesture = null;
        }
      }
      monitor.timer = setInterval(() => {
        if (this.postAdStabilityMonitors.get(key) !== monitor) return;
        const now = Date.now();
        const activeContext = monitor.contextId ? this.mediaContexts.getContext(monitor.contextId) : null;
        if (!this.configStore.get().enabled || this.channelEpoch !== monitor.epoch || this.currentChannel && monitor.channel && this.currentChannel !== monitor.channel || (monitor.contextId ? !activeContext || activeContext.adState?.isAdActive : this.status.isAdActive)) {
          this.#clearPostAdStabilityMonitor(monitor.contextId);
          return;
        }
        const currentVideo = this.#findPrimaryVideo(Boolean(monitor.video?.closest?.('[data-a-target="video-player"], .video-player')), monitor.contextId);
        if (!currentVideo || currentVideo.error || currentVideo.networkState === 3) {
          this.#updateStatus({ recoveryState: "unstable", playbackOutcome: "progress-not-stable" });
          this.#clearPostAdStabilityMonitor(monitor.contextId);
          return;
        }
        if (currentVideo.paused) {
          if (monitor.pauseOrigin === "user" || monitor.pauseOrigin === "pip-control" || this.playerRegistry.getPlayerByElement(currentVideo)?.userPaused === true) {
            this.#updateStatus({ recoveryState: "skipped-paused", playbackOutcome: "user-paused" });
            this.#clearPostAdStabilityMonitor(monitor.contextId);
            return;
          }
          const maxMonitorDurationMs = monitor.extendedWatch ? 12e4 : 6e4;
          if (now - monitor.startedAt >= maxMonitorDurationMs) {
            if (monitor.pauseOrigin !== "background-preserved" && monitor.pauseOrigin !== "unknown-preserved") {
              const failWdKey = monitor.recoveryContextId || this.#getWatchdogContextKey(monitor.contextId);
              if (failWdKey) {
                this.recoveryManager.recordWatchdogSignal({
                  contextId: failWdKey,
                  channelEpoch: monitor.epoch,
                  trigger: "repeated-recovery-failure",
                  recoveryOwner: "stability-monitor",
                  action: "monitor-timeout-paused",
                  forceSafeMode: true,
                  now
                });
                this.#syncWatchdogStatus();
              }
              this.#updateStatus({ recoveryState: "unstable", playbackOutcome: "progress-not-stable" });
            }
            this.#clearPostAdStabilityMonitor(monitor.contextId);
            return;
          }
          if (monitor.pauseOrigin === "background-preserved" || monitor.pauseOrigin === "unknown-preserved") {
            if (!monitor.pauseLogged) {
              monitor.pauseLogged = true;
              this.#updateStatus({ recoveryState: "skipped-paused", playbackOutcome: "pause-preserved-unknown-origin" });
              this.logger.warn("Engine", "Post-ad playback pause preserved because origin could not be proven unintended", {
                channel: monitor.channel,
                contextId: monitor.contextId,
                pauseOrigin: monitor.pauseOrigin,
                callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId)
              });
            }
            return;
          }
          if (monitor.pauseRetrySuppressed) {
            if (!monitor.pauseRetrySuppressionLogged) {
              monitor.pauseRetrySuppressionLogged = true;
              this.#updateStatus({ recoveryState: "unstable", playbackOutcome: "pause-recurred-after-recovery" });
              this.logger.warn("Engine", "Post-ad resume retry suppressed after pause recurred before media progress", {
                channel: monitor.channel,
                contextId: monitor.contextId,
                attempts: monitor.pauseResumeAttempts,
                pauseOrigin: monitor.pauseOrigin,
                callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId)
              });
            }
            this.#clearPostAdStabilityMonitor(monitor.contextId);
            return;
          }
          const eligibleAutoPause = monitor.pauseOrigin === "unattributed-after-clean-progress" || monitor.pauseOrigin === "unattributed-after-clean-handoff";
          if (eligibleAutoPause && now - monitor.pauseStartedAt >= STALL_AUTO_PAUSE_RESUME_DELAY_MS && monitor.pauseResumeAttempts === 0) {
            monitor.pauseResumeAttempts += 1;
            monitor.progressSincePauseResume = false;
            monitor.attempts += 1;
            monitor.lastAttemptAt = now;
            const nudged = this.#nudgeVideoToLiveBuffer(currentVideo, "late-post-ad-automatic-pause");
            const requested = this.#requestVideoPlay(currentVideo, "late-post-ad-automatic-pause", {
              allowPaused: true,
              onResolved: () => {
                if (this.postAdStabilityMonitors.get(key) === monitor) {
                  this.#updateStatus({ recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1 });
                }
              }
            });
            if (nudged && !requested) {
              this.#updateStatus({ recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1 });
            }
            this.logger.warn("Engine", "Attempted one bounded resume after an evidenced post-ad stall/gap pause", {
              channel: monitor.channel,
              contextId: monitor.contextId,
              pauseOrigin: monitor.pauseOrigin,
              nudged,
              requested,
              attempt: monitor.pauseResumeAttempts,
              callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId)
            });
          } else if (!eligibleAutoPause && !monitor.pauseLogged) {
            monitor.pauseLogged = true;
            this.logger.warn("Engine", "Post-ad playback is paused with no reliable ownership signal; preserving pause", {
              channel: monitor.channel,
              contextId: monitor.contextId,
              pauseOrigin: monitor.pauseOrigin || "unattributed",
              callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId)
            });
          }
          return;
        }
        const sourceKey = this.#getVideoSourceKey(currentVideo);
        const currentTime = Number(currentVideo.currentTime || 0);
        const currentFrames = this.#getDecodedFrameCount(currentVideo);
        if (currentVideo !== monitor.video || sourceKey !== monitor.sourceKey) {
          try {
            monitor.video?.removeEventListener?.("pause", monitor.onPause);
            monitor.video?.removeEventListener?.("play", monitor.onPlay);
          } catch {
          }
          monitor.video = currentVideo;
          try {
            currentVideo.addEventListener?.("pause", monitor.onPause);
            currentVideo.addEventListener?.("play", monitor.onPlay);
          } catch {
          }
          monitor.sourceKey = sourceKey;
          monitor.lastTime = currentTime;
          monitor.lastFrames = currentFrames;
          monitor.stalledPolls = 0;
          monitor.interruptionObserved = true;
          return;
        }
        const framesAdvanced = currentFrames !== null && monitor.lastFrames !== null && currentFrames > monitor.lastFrames;
        const timeAdvanced = Number.isFinite(currentTime) && currentTime - monitor.lastTime >= 0.05;
        monitor.lastTime = currentTime;
        monitor.lastFrames = currentFrames;
        if (timeAdvanced || framesAdvanced) {
          monitor.stalledPolls = 0;
          this.stallPlayRejected = false;
          monitor.progressSincePauseResume = true;
          monitor.pauseRetrySuppressed = false;
          monitor.pauseRetrySuppressionLogged = false;
          monitor.pauseResumeAttempts = 0;
          monitor.pauseOrigin = null;
          monitor.pauseStartedAt = 0;
          monitor.pauseLogged = false;
          const okWdKey = monitor.recoveryContextId || this.#getWatchdogContextKey(monitor.contextId);
          if (okWdKey) {
            const hasUnresolvedGap = Boolean(this.#getDisjointTimelineGap(currentVideo));
            const exitRes = this.recoveryManager.recordHealthyProgress({
              contextId: okWdKey,
              channelEpoch: monitor.epoch,
              timelineCompatible: !hasUnresolvedGap,
              playerValid: !currentVideo.error && currentVideo.networkState !== 3,
              now
            });
            if (exitRes.exitedSafeMode) {
              this.logger.info("Engine", "Automatic Safe Mode exited after sustained verified playback progress", {
                channel: monitor.channel,
                contextId: monitor.contextId
              });
              const isStillDowngraded = monitor.contextId ? this.#getQualityRestoreState(monitor.contextId)?.isDowngraded : this.status.isDowngradedQuality;
              const ctxAdActive = activeContext ? activeContext.adState?.isAdActive === true : this.status.isAdActive;
              if (isStillDowngraded && monitor.channel && monitor.epoch === this.channelEpoch && !ctxAdActive) {
                void this.maybeRestoreOriginalQuality(
                  monitor.channel,
                  monitor.epoch,
                  this.configStore.get(),
                  this.channelAbortController?.signal,
                  monitor.contextId
                );
              }
            }
            this.#syncWatchdogStatus();
          }
        } else {
          monitor.stalledPolls += 1;
          if (monitor.stalledPolls >= 2) monitor.interruptionObserved = true;
          if (monitor.stalledPolls === 2) {
            const stallWdKey = monitor.recoveryContextId || this.#getWatchdogContextKey(monitor.contextId);
            if (stallWdKey) {
              this.recoveryManager.recordWatchdogSignal({
                contextId: stallWdKey,
                channelEpoch: monitor.epoch,
                trigger: "decoder-stall",
                recoveryOwner: "stability-monitor",
                action: "post-ad-freeze-detected",
                now
              });
              this.#syncWatchdogStatus();
            }
            this.logger.warn("Engine", "Post-ad playback froze after initial progress; bounded stability recovery started", {
              channel: monitor.channel,
              contextId: monitor.contextId,
              elapsedMs: now - monitor.startedAt,
              readyState: currentVideo.readyState ?? null,
              networkState: currentVideo.networkState ?? null,
              bufferAheadSeconds: this.#getBufferAheadSeconds(monitor.contextId)
            });
          }
          if (monitor.stalledPolls >= 3 && monitor.attempts < POST_AD_RECOVERY_MAX_ATTEMPTS && (monitor.attempts === 0 || now - monitor.lastAttemptAt >= POST_AD_RECOVERY_COOLDOWN_MS)) {
            monitor.attempts += 1;
            monitor.lastAttemptAt = now;
            monitor.stalledPolls = 0;
            this.#updateStatus({ recoveryAttemptsCount: this.status.recoveryAttemptsCount + 1 });
            const nudged = this.#nudgeVideoToLiveBuffer(currentVideo, "late-post-ad-freeze");
            const requested = this.#requestVideoPlay(currentVideo, "late-post-ad-freeze", { allowPaused: false });
            if (nudged || requested) this.#updateStatus({ recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1 });
            this.logger.warn("Engine", "Applied bounded recovery for a late post-ad playback freeze", {
              channel: monitor.channel,
              contextId: monitor.contextId,
              attempt: monitor.attempts,
              nudged,
              playRequested: requested
            });
          }
        }
        if (!monitor.confirmedAt60s && now - monitor.startedAt >= 6e4) {
          monitor.confirmedAt60s = true;
          const stable = !monitor.interruptionObserved && !currentVideo.paused && currentVideo.readyState > 2 && (timeAdvanced || framesAdvanced);
          if (stable) {
            this.recoveryManager.confirmStablePlayback({
              contextId: monitor.recoveryContextId,
              channelEpoch: monitor.epoch
            });
            monitor.extendedWatch = true;
            this.#updateStatus({
              recoveryState: "stable",
              handoffPhase: "playback-stable",
              playbackOutcome: "stable-playback-observed",
              recoverySuccessCount: this.status.recoverySuccessCount + 1
            });
            return;
          }
          this.#updateStatus({
            recoveryState: "unstable",
            playbackOutcome: "progress-not-stable"
          });
          this.#clearPostAdStabilityMonitor(monitor.contextId);
          return;
        }
        if (monitor.extendedWatch && now - monitor.startedAt >= 12e4) {
          const stillStable = !monitor.interruptionObserved && !currentVideo.paused && currentVideo.readyState > 2 && (timeAdvanced || framesAdvanced);
          if (!stillStable) {
            this.#updateStatus({
              recoveryState: "unstable",
              playbackOutcome: "progress-not-stable"
            });
          }
          this.#clearPostAdStabilityMonitor(monitor.contextId);
        }
      }, POST_AD_RECOVERY_POLL_MS);
      this.postAdStabilityMonitors.set(key, monitor);
    }
    startPostAdRecovery(channel, epoch, contextId = null) {
      this.#clearPostAdStabilityMonitor(contextId);
      if (contextId) this.#stopPostAdRecovery("cancelled", {}, contextId);
      else this.#stopPostAdRecovery("cancelled");
      if (typeof document === "undefined" || !this.configStore.get().enabled) {
        this.#updateStatus({ recoveryState: "idle" });
        return;
      }
      const initialVideo = this.#findPrimaryVideo(false, contextId);
      const initialPauseOrigin = initialVideo ? this.videoPauseOrigins.get(initialVideo) : null;
      const initialRecoverableHandoffPause = Boolean(
        initialVideo?.paused && ["automatic", "unattributed-after-clean-handoff"].includes(initialPauseOrigin || (!contextId ? this.videoPauseOrigin : null)) && (this.#hasCurrentVerifiedCleanHandoff(Date.now(), contextId) || this.#hasRecentCleanHandoff(Date.now(), contextId))
      );
      const userPaused = Boolean(initialVideo?.paused && !initialRecoverableHandoffPause);
      if (userPaused) {
        if (initialVideo) this.playbackManager.markUserPaused(initialVideo, true);
        this.#updateStatus({ recoveryState: "skipped-paused" });
        return;
      }
      const initialPlayerEntry = initialVideo ? this.playerRegistry.getPlayerByElement(initialVideo) || this.playerRegistry.register(initialVideo) : null;
      const isPlayerBoundToContext = Boolean(initialPlayerEntry?.contextId && (!contextId || initialPlayerEntry.contextId === contextId));
      const resolvedContextId = isPlayerBoundToContext ? initialPlayerEntry.contextId : contextId || null;
      this.postAdRecoveryContextId = resolvedContextId;
      const recoveryContextId = initialPlayerEntry && isPlayerBoundToContext ? `${resolvedContextId}|${initialPlayerEntry.id}` : resolvedContextId || (initialPlayerEntry ? `player:${initialPlayerEntry.id}` : channel ? `ch:${String(channel).toLowerCase()}` : null);
      if (initialVideo?.error) {
        this.#updateStatus({ recoveryState: "failed" });
        return;
      }
      if (recoveryContextId) {
        if (!this.recoveryManager.canAttempt({ contextId: recoveryContextId, channelEpoch: epoch, userPaused })) {
          if (!userPaused) {
            const wasSafe = this.status.safeModeActive;
            const sig = this.recoveryManager.recordWatchdogSignal({
              contextId: recoveryContextId,
              channelEpoch: epoch,
              trigger: "repeated-recovery-failure",
              recoveryOwner: "post-ad-recovery",
              action: "recovery-budget-exhausted",
              forceSafeMode: true
            });
            this.#syncWatchdogStatus();
            if (!wasSafe && sig.activatedSafeMode) {
              this.logger.warn("Engine", "Automatic Safe Mode activated after recovery budget exhaustion", {
                channel,
                contextId: resolvedContextId,
                recoveryContextId,
                reason: sig.safeModeReason
              });
            }
            if (initialVideo && initialVideo.isConnected !== false) {
              this.#startPostAdStabilityMonitor({
                channel,
                epoch,
                contextId: resolvedContextId,
                recoveryContextId,
                lastUserGestureAt: this.lastUserGestureAt
              }, initialVideo, { passiveOnly: true });
            }
          }
          this.#updateStatus({ recoveryState: "failed" });
          return;
        }
        const token = this.recoveryManager.beginAttempt({
          contextId: recoveryContextId,
          channelEpoch: epoch
        });
        if (token) {
          this.recoveryTokens.set(recoveryContextId, token);
          if (resolvedContextId) this.#setBoundedMapEntry(this.recoveryContextKeysByMediaContext, resolvedContextId, recoveryContextId, 64);
        }
      }
      const generation = contextId ? (this.postAdRecoveryGenerationByContext.get(contextId) || 0) + 1 : ++this.recoveryGeneration;
      if (contextId) this.#setBoundedMapEntry(this.postAdRecoveryGenerationByContext, contextId, generation, 64);
      const initialInContainer = Boolean(
        initialVideo?.closest?.('[data-a-target="video-player"], .video-player')
      );
      const meta = {
        channel,
        contextId: resolvedContextId,
        recoveryContextId,
        epoch,
        generation,
        startedAt: Date.now(),
        attempts: 0,
        playAttempted: false,
        lastAttemptAt: 0,
        hadPlayerContainer: initialInContainer,
        videoElement: initialVideo,
        sourceKey: this.#getVideoSourceKey(initialVideo),
        baselineTime: initialVideo ? Number(initialVideo.currentTime || 0) : null,
        lastObservedTime: initialVideo ? Number(initialVideo.currentTime || 0) : null,
        lastObservedFrames: this.#getDecodedFrameCount(initialVideo),
        ignoreNextDelta: false,
        stalledReadyPolls: 0,
        blackScreenWarned: false,
        onSeekEvent: null,
        onPauseEvent: null,
        onUserGesture: null,
        pauseOrigin: initialRecoverableHandoffPause ? "unattributed-after-clean-handoff" : "unattributed",
        pauseStartedAt: initialRecoverableHandoffPause ? Date.now() : 0,
        lastUserGestureAt: this.lastUserGestureAt,
        autoPauseResumeEligible: initialRecoverableHandoffPause,
        autoPauseResumeAttempts: 0,
        lastAutoPauseResumeAt: 0
      };
      this.#attachRecoveryVideoListeners(meta, initialVideo);
      if (!resolvedContextId) this.postAdRecoveryMeta = meta;
      this.#updateStatus({ recoveryState: "pending" });
      const timerHandle = setInterval(() => {
        if (!this.#isRecoveryMetaCurrent(meta)) {
          return;
        }
        if (!this.configStore.get().enabled || this.channelEpoch !== meta.epoch || this.currentChannel && meta.channel && this.currentChannel !== meta.channel || (resolvedContextId ? Boolean(
          this.mediaContexts.getContext(resolvedContextId)?.adState?.isAdActive || this.mediaContexts.getContext(resolvedContextId)?.adState?.primaryAdActive
        ) : this.status.isAdActive)) {
          this.#stopPostAdRecovery("cancelled", {}, resolvedContextId);
          return;
        }
        const now = Date.now();
        if (now - meta.startedAt >= POST_AD_RECOVERY_MAX_DURATION_MS) {
          const curVideo = this.#findPrimaryVideo(meta.hadPlayerContainer, resolvedContextId);
          if (!curVideo) {
            this.logger.warn("Engine", "Post-ad recovery target video unavailable; playback progress was not observable", {
              channel: meta.channel,
              contextId: resolvedContextId,
              attempts: meta.attempts,
              boundPlayerCount: resolvedContextId ? this.mediaContexts.getContext(resolvedContextId)?.playerIds?.size ?? 0 : null,
              activePlayerCount: this.playerRegistry.size
            });
            this.#stopPostAdRecovery("target-unavailable", { playbackOutcome: "unknown" }, resolvedContextId);
            return;
          }
          const postAdResynced = this.#tryRecoverDisjointTimelineBuffer(curVideo, "post-ad-timeout-check");
          if (postAdResynced && !meta.timeoutResyncExtended) {
            meta.timeoutResyncExtended = true;
            meta.startedAt = now - (POST_AD_RECOVERY_MAX_DURATION_MS - 4e3);
            meta.baselineTime = Number(curVideo.currentTime || 0);
            meta.lastObservedTime = meta.baselineTime;
            meta.lastObservedFrames = this.#getDecodedFrameCount(curVideo);
            this.#requestVideoPlay(curVideo, "post-ad-timeout-resync", { allowPaused: false });
            return;
          }
          this.logger.warn("Engine", "Post-ad playback recovery timed out without observed progress", {
            channel: meta.channel,
            contextId: resolvedContextId,
            attempts: meta.attempts,
            bufferAheadSeconds: this.#getBufferAheadSeconds(resolvedContextId),
            readyState: curVideo.readyState ?? null,
            networkState: curVideo.networkState ?? null,
            bufferedRangesCount: curVideo.buffered?.length ?? 0,
            disjointResyncAttempted: postAdResynced,
            disjointResyncRejectReason: postAdResynced ? null : this.lastDisjointRejectReason || null
          });
          this.#stopPostAdRecovery("timed-out", {
            recoveryTimeoutsCount: this.status.recoveryTimeoutsCount + 1,
            handoffPhase: "recovery-timed-out",
            playbackOutcome: "unknown"
          }, resolvedContextId);
          return;
        }
        const video = this.#findPrimaryVideo(meta.hadPlayerContainer, resolvedContextId);
        if (!video) {
          this.#detachRecoveryVideoListeners(meta);
          meta.videoElement = null;
          meta.sourceKey = "";
          meta.baselineTime = null;
          meta.lastObservedTime = null;
          meta.lastObservedFrames = null;
          meta.ignoreNextDelta = false;
          return;
        }
        if (video.error || video.networkState === 3) {
          this.logger.warn("Engine", "Post-ad playback recovery stopped on media/network error", {
            channel: meta.channel,
            code: video.error?.code ?? "no-source",
            networkState: video.networkState ?? null
          });
          this.#stopPostAdRecovery("failed", { playbackOutcome: "unknown" }, resolvedContextId);
          return;
        }
        if (video.paused) {
          const entry = this.playerRegistry.getPlayerByElement(video);
          const canResumeAutomaticPause = entry?.userPaused !== true && meta.pauseOrigin === "unattributed-after-clean-handoff" && meta.autoPauseResumeEligible && (this.#hasCurrentVerifiedCleanHandoff(now, resolvedContextId) || this.#hasRecentCleanHandoff(now, resolvedContextId));
          if (!canResumeAutomaticPause) {
            this.#stopPostAdRecovery("skipped-paused", {}, resolvedContextId);
            return;
          }
          if (now - meta.pauseStartedAt < STALL_AUTO_PAUSE_RESUME_DELAY_MS) return;
          if (meta.autoPauseResumeAttempts >= POST_AD_AUTO_PAUSE_MAX_RESUMES) {
            this.#stopPostAdRecovery("failed", { playbackOutcome: "unknown" }, resolvedContextId);
            return;
          }
          if (meta.autoPauseResumeAttempts > 0 && now - meta.lastAutoPauseResumeAt < POST_AD_RECOVERY_COOLDOWN_MS) return;
          meta.autoPauseResumeAttempts += 1;
          meta.lastAutoPauseResumeAt = now;
          meta.attempts += 1;
          meta.lastAttemptAt = now;
          this.#updateStatus({ recoveryAttemptsCount: this.status.recoveryAttemptsCount + 1 });
          if (this.stallPlayRejected && meta.autoPauseResumeAttempts > 1) {
            this.#stopPostAdRecovery("failed", { playbackOutcome: "play-rejected" }, resolvedContextId);
            return;
          }
          this.#nudgeVideoToLiveBuffer(video, "post-ad-automatic-pause");
          const requested = this.#requestVideoPlay(video, "post-ad-automatic-pause", {
            allowPaused: true,
            onResolved: () => {
              if (this.#isRecoveryMetaCurrent(meta)) {
                this.#updateStatus({
                  recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1
                });
              }
            }
          });
          this.logger.debug("Engine", "Attempted bounded resume after verified post-ad automatic pause", {
            channel: meta.channel,
            requested,
            attempt: meta.autoPauseResumeAttempts
          });
          return;
        }
        const curTime = Number(video.currentTime || 0);
        const nextSourceKey = this.#getVideoSourceKey(video);
        if (this.#tryRecoverDisjointTimelineBuffer(video, "post-ad-recovery")) {
          const resyncedTime = Number(video.currentTime || 0);
          meta.baselineTime = resyncedTime;
          meta.lastObservedTime = resyncedTime;
          meta.lastObservedFrames = this.#getDecodedFrameCount(video);
          meta.ignoreNextDelta = true;
          return;
        }
        if (video !== meta.videoElement || nextSourceKey !== meta.sourceKey) {
          if (video.closest?.('[data-a-target="video-player"], .video-player')) {
            meta.hadPlayerContainer = true;
          }
          this.#attachRecoveryVideoListeners(meta, video);
          meta.videoElement = video;
          meta.sourceKey = nextSourceKey;
          meta.baselineTime = curTime;
          meta.lastObservedTime = curTime;
          meta.lastObservedFrames = this.#getDecodedFrameCount(video);
          meta.ignoreNextDelta = false;
          meta.playAttempted = false;
          return;
        }
        if (video.seeking) {
          meta.baselineTime = curTime;
          meta.lastObservedTime = curTime;
          meta.lastObservedFrames = this.#getDecodedFrameCount(video);
          meta.ignoreNextDelta = true;
          return;
        }
        const currentFrames = this.#getDecodedFrameCount(video);
        const framesAvailable = currentFrames !== null && meta.lastObservedFrames !== null;
        const framesAdvanced = framesAvailable && currentFrames > meta.lastObservedFrames;
        if (meta.ignoreNextDelta || meta.baselineTime === null || meta.lastObservedTime === null) {
          meta.baselineTime = curTime;
          meta.lastObservedTime = curTime;
          meta.lastObservedFrames = currentFrames;
          meta.ignoreNextDelta = false;
        } else {
          const deltaSinceLast = curTime - meta.lastObservedTime;
          if (deltaSinceLast < 0 || deltaSinceLast > 2.5) {
            meta.baselineTime = curTime;
            meta.lastObservedTime = curTime;
            meta.lastObservedFrames = currentFrames;
          } else {
            meta.lastObservedTime = curTime;
            meta.lastObservedFrames = currentFrames;
            const advancedFromBaseline = curTime - meta.baselineTime >= POST_AD_PROGRESS_THRESHOLD_S;
            const decodedProgress = !framesAvailable || framesAdvanced;
            if ((advancedFromBaseline || deltaSinceLast >= 0.15) && video.readyState > 2 && decodedProgress) {
              this.logger.debug("Engine", "Post-ad playback progress observed", {
                channel: meta.channel,
                elapsedMs: now - meta.startedAt,
                bufferAheadSeconds: this.#getBufferAheadSeconds(resolvedContextId)
              });
              this.#startPostAdStabilityMonitor(meta, video);
              this.#releaseRecoveryOwner(video, "post-ad-recovery");
              const postAdKey = resolvedContextId && this.lastProcessedAdBreakKeyByContext.get(resolvedContextId) || this.lastProcessedAdBreakKey;
              this.#confirmAdBreakSuppressed(postAdKey, {
                reason: "post-ad-playback-progress-confirmed",
                elapsedMs: now - meta.startedAt
              });
              this.#stopPostAdRecovery("stability-monitoring", {
                handoffPhase: "playback-resumed",
                playbackOutcome: "progress-observed"
              }, resolvedContextId);
              return;
            }
            if (video.readyState > 2 && (deltaSinceLast < 0.05 || framesAvailable && !framesAdvanced) && !video.paused) {
              meta.stalledReadyPolls += 1;
              if (meta.stalledReadyPolls >= 2 && !meta.blackScreenWarned) {
                meta.blackScreenWarned = true;
                this.logger.warn("Engine", "Ready video element stalled without time progression (potential black screen)", {
                  channel: meta.channel,
                  readyState: video.readyState,
                  networkState: video.networkState ?? null,
                  bufferAheadSeconds: this.#getBufferAheadSeconds(resolvedContextId),
                  bufferedRangesCount: video.buffered?.length ?? 0
                });
              }
            } else {
              meta.stalledReadyPolls = 0;
            }
          }
        }
        if ((video.readyState <= 2 || meta.stalledReadyPolls >= 3) && meta.attempts < POST_AD_RECOVERY_MAX_ATTEMPTS && (meta.attempts === 0 || now - meta.lastAttemptAt >= POST_AD_RECOVERY_COOLDOWN_MS)) {
          meta.attempts += 1;
          meta.lastAttemptAt = now;
          this.#updateStatus({
            recoveryAttemptsCount: this.status.recoveryAttemptsCount + 1
          });
          const nudged = this.#nudgeVideoToLiveBuffer(video, "post-ad-recovery");
          if (nudged) {
            const postNudgeTime = Number(video.currentTime || 0);
            meta.baselineTime = postNudgeTime;
            meta.lastObservedTime = postNudgeTime;
            meta.ignoreNextDelta = true;
            this.#updateStatus({
              recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1
            });
          }
          if (!meta.playAttempted) {
            meta.playAttempted = this.#requestVideoPlay(video, "post-ad-recovery", {
              onResolved: () => {
                if (!nudged && this.#isRecoveryMetaCurrent(meta)) {
                  this.#updateStatus({
                    recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1
                  });
                }
              }
            });
          }
        }
      }, POST_AD_RECOVERY_POLL_MS);
      if (resolvedContextId) {
        const prevCtxTimer = this.postAdRecoveryTimersByContext.get(resolvedContextId);
        if (prevCtxTimer) clearInterval(prevCtxTimer);
        this.postAdRecoveryTimersByContext.set(resolvedContextId, timerHandle);
        this.#setBoundedMapEntry(this.postAdRecoveryMetaByContext, resolvedContextId, meta, 64);
      } else {
        this.postAdRecoveryTimer = timerHandle;
        this.postAdRecoveryMeta = meta;
      }
    }
    #nudgeVideoToLiveBuffer(video, context = "stall-guard") {
      if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length <= 0) return false;
      const currentTime = Number(video.currentTime);
      if (!Number.isFinite(currentTime) || currentTime < 0) return false;
      const ranges = [];
      try {
        for (let i = 0; i < video.buffered.length; i += 1) {
          const start = Number(video.buffered.start(i));
          const end = Number(video.buffered.end(i));
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return false;
          ranges.push({ start, end });
        }
      } catch {
        return false;
      }
      const currentRange = ranges.find(({ start, end }) => start <= currentTime + 0.05 && end >= currentTime - 0.05);
      if (currentRange) {
        const contiguousAhead = Math.max(0, currentRange.end - currentTime);
        if (contiguousAhead > MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS || contiguousAhead >= 0.5) return false;
      }
      const nextRange = ranges.find(({ start, end }) => start > currentTime + 0.1 && end - start >= 0.1);
      if (!nextRange || nextRange.start - currentTime > MAX_BUFFER_GAP_SEEK_SECONDS) return false;
      const target = Math.min(nextRange.start + 0.02, nextRange.end);
      if (target <= currentTime || target - currentTime > MAX_BUFFER_GAP_SEEK_SECONDS + 0.02) return false;
      const owner = this.#inferRecoveryOwner(context);
      const playerEntry = this.playerRegistry.getPlayerByElement(video);
      const prevOwnerEntry = this.recoveryOwnerByVideo.get(video);
      const hadSameOwner = Boolean(prevOwnerEntry && prevOwnerEntry.epoch === this.channelEpoch && Date.now() < prevOwnerEntry.expiresAt && prevOwnerEntry.owner === owner);
      if (!this.#claimRecoveryOwner(video, owner, playerEntry?.contextId || null)) {
        return false;
      }
      const bufferAheadBefore = currentRange ? Number(Math.max(0, currentRange.end - currentTime).toFixed(3)) : 0;
      video.currentTime = target;
      if (!hadSameOwner && owner !== "pbp-scenario-a" && !this.pendingRecoveryPlayByVideo.has(video)) {
        this.#releaseRecoveryOwner(video, owner);
      }
      this.logger.debug("Engine", "Buffer gap recovery", {
        context,
        owner,
        bufferAheadBefore,
        bufferAheadAfter: Number(Math.max(0, nextRange.end - video.currentTime).toFixed(3)),
        gapSeconds: Number((nextRange.start - currentTime).toFixed(3))
      });
      return true;
    }
    #triggerStrictEntryRecovery() {
      if (typeof document === "undefined") return;
      const now = Date.now();
      if (now - this.lastEntryRecoveryAt < 2e3 || now - this.lastNudgeAt < 2200) return;
      const video = this.#findPrimaryVideo();
      if (!video || video.paused || video.error) return;
      const contiguousAhead = this.#getBufferAheadSeconds();
      if (contiguousAhead !== null && contiguousAhead >= 0.5) {
        return;
      }
      this.lastEntryRecoveryAt = now;
      if (this.#nudgeVideoToLiveBuffer(video, "strict-entry-recovery") || this.#tryRecoverDisjointTimelineBuffer(video, "strict-entry-recovery")) {
        this.lastNudgeAt = now;
        this.#requestVideoPlay(video, "strict-entry-recovery");
        this.logger.debug("Engine", "Triggered fast strict-entry buffer recovery");
      }
    }
    /**
     * Stage 1: Attempts to fetch a clean master playlist from the configured backend proxy.
     * Returns null on disabled/error/timeout so callers fall back silently to Stage 3.
     */
    async tryFetchMasterViaProxy(originalUrl, { signal, workerId = null } = {}) {
      if (signal?.aborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
      const cfg = typeof this.configStore.getPrivateConfig === "function" ? this.configStore.getPrivateConfig() : this.configStore.get();
      const channel = extractChannelFromUrl(originalUrl);
      if (!workerId && this.pageChannelAuthoritative && channel && channel !== this.currentChannel && this.retiredPageChannels.has(channel)) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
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
      const channelSignal = this.channelAbortController.signal;
      const combinedSignal = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([channelSignal, signal]) : signal || channelSignal;
      try {
        const manifest = await this.#requestViaGmOrFetch(
          targetUrl,
          headers,
          PROXY_TIMEOUT_MS,
          combinedSignal
        );
        if (signal?.aborted || requestEpoch !== this.channelEpoch) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return null;
        }
        if (!manifest || !manifest.trimStart().startsWith("#EXTM3U")) {
          throw new Error("Proxy returned non-M3U8 payload");
        }
        const guarded = filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
        this.#indexMasterRenditions(originalUrl, guarded);
        this.#updateStatus({
          activeStage: "stage-1-proxy",
          proxyStatus: "ok",
          isAdActive: false
        });
        this.logger.info("Stage1", `Loaded clean master manifest via proxy for "${channel}"`);
        return guarded;
      } catch (err) {
        if (signal?.aborted || requestEpoch !== this.channelEpoch || err?.name === "AbortError") {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return null;
        }
        this.#updateStatus({ proxyStatus: "fallback" });
        this.logger.warn("Stage1", `Proxy failed for "${channel}", falling back to Stage 3: ${err.message}`);
        return null;
      }
    }
    /**
     * 04-098 / 04-099 / 04-102 / 04-103 / 04-106:
     * Acquires a clean-candidate master playlist BEFORE the initial media playlist
     * request so pre-roll ads can be avoided from frame 0 without cross-playlist splicing.
     * Verifies candidate video renditions structurally and filters out ad-contaminated
     * or unverified renditions, enforces a hard independent deadline, and coalesces
     * concurrent master requests per channel epoch.
     */
    async tryAcquireCleanMaster(originalUrl, { signal, allowMidRollReacquire = false, commitState = true, workerId = null, contextId = null } = {}) {
      if (workerId && !this.getWorkerContext(workerId)) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
      const channel = extractChannelFromUrl(originalUrl);
      if (!workerId && this.pageChannelAuthoritative && channel && channel !== this.currentChannel && this.retiredPageChannels.has(channel)) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
      if (workerId) {
        const workerCtx = this.getWorkerContext(workerId);
        if (workerCtx && workerCtx.channel && channel && workerCtx.channel !== channel) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return null;
        }
      }
      if (channel) {
        this.#handleChannelChange(channel);
      }
      if (signal?.aborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        this.#updateStatus({
          cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
          cleanMasterCallerCancelledCount: this.status.cleanMasterCallerCancelledCount + 1,
          lastCleanMasterSkipReason: "caller-aborted"
        });
        return null;
      }
      const cfg = this.configStore.get();
      if (!cfg.enabled || !channel) {
        this.#updateStatus({
          cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
          lastCleanMasterSkipReason: !cfg.enabled ? "disabled" : "no-channel"
        });
        return null;
      }
      const workerRecForAcq = workerId ? this.workerRegistry.getWorker(workerId) : null;
      if (workerRecForAcq?.contextId) {
        this.mediaContexts.nextAcquisitionGeneration(workerRecForAcq.contextId);
      }
      const acqKey = this.acquisitionManager.buildKey({
        contextId: contextId || workerRecForAcq?.contextId || null,
        channel,
        channelEpoch: this.channelEpoch,
        compatibilityKey: allowMidRollReacquire ? "midroll" : "master"
      });
      if (acqKey && this.acquisitionManager.isContaminated(acqKey)) {
        this.#updateStatus({
          cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
          lastCleanMasterSkipReason: "contaminated-cooldown"
        });
        return null;
      }
      const nowMs = Date.now();
      const acquisitionContextId = contextId || workerRecForAcq?.contextId || null;
      const clearOwnedQualityRestoreCandidate = () => {
        if (this.pendingCleanMasterQualityRestore?.acquisitionId === entry.acquisitionId) {
          this.pendingCleanMasterQualityRestore = null;
          if (this.status.qualityRestoreState === "candidate-ready" && this.status.isDowngradedQuality) {
            this.#updateStatus({ qualityRestoreState: "waiting" });
          }
        }
      };
      const pendingVerified = this.pendingVerifiedCleanMaster;
      const pendingCooldownUntil = pendingVerified?.profileId ? this.contaminatedProfileCooldowns.get(pendingVerified.profileId) || 0 : 0;
      if (pendingVerified?.profileId && pendingCooldownUntil > 0 && pendingCooldownUntil <= nowMs) {
        this.contaminatedProfileCooldowns.delete(pendingVerified.profileId);
      }
      if (commitState && pendingVerified && pendingVerified.channel === channel && pendingVerified.epoch === this.channelEpoch && pendingVerified.expiresAt > nowMs && pendingCooldownUntil <= nowMs) {
        this.pendingVerifiedCleanMaster = null;
        this.#indexMasterRenditions(originalUrl, pendingVerified.masterManifest);
        this.channelMasterAcquired = true;
        this.establishedMasterAcquisitionId = pendingVerified.acquisitionId;
        this.contaminatedAcquisitionId = null;
        const isQualityRestoreHandoff = this.status.isDowngradedQuality && this.status.qualityRestoreState === "candidate-ready";
        if (isQualityRestoreHandoff) {
          this.#recordQualityRestoreHandoff(channel, this.channelEpoch);
        }
        this.#updateStatus({
          activeStage: pendingVerified.source === "proxy" ? "stage-1-proxy" : "stage-2-clean-master",
          activeProfile: pendingVerified.profileId,
          lastCleanMasterProfileId: pendingVerified.profileId,
          isAdActive: false,
          cleanMasterReturnedCount: this.status.cleanMasterReturnedCount + 1,
          cleanMasterDeliveredCount: this.status.cleanMasterDeliveredCount + 1,
          ...isQualityRestoreHandoff ? { qualityRestoreState: "handed-off" } : {},
          lastCleanMasterOutcome: pendingVerified.source === "proxy" ? "proxy-acquired" : "acquired",
          lastCleanMasterRejectionReason: null,
          lastCleanMasterSkipReason: null
        });
        return pendingVerified.masterManifest;
      }
      const isContaminatedMaster = this.establishedMasterAcquisitionId !== null && this.contaminatedAcquisitionId === this.establishedMasterAcquisitionId;
      const requestEpoch = this.channelEpoch;
      const inflightKey = acquisitionContextId ? `${channel}:${requestEpoch}:${acquisitionContextId}` : `${channel}:${requestEpoch}`;
      let entry = this.acquisitionManager.getInFlightEntry(inflightKey);
      const effectiveReacquireCooldownMs = !this.status.isAdActive && allowMidRollReacquire ? 0 : CLEAN_MASTER_REACQUIRE_COOLDOWN_MS;
      const isEligibleForAdReacquire = allowMidRollReacquire || this.status.isAdActive && (!this.channelMasterAcquired || this.establishedMasterAcquisitionId === null || isContaminatedMaster);
      const lastReacquireAt = acquisitionContextId ? this.lastCleanMasterReacquireAtByContext.has(acquisitionContextId) ? this.lastCleanMasterReacquireAt === 0 && this.lastCleanMasterReacquireAtByContext.size === 1 ? 0 : this.lastCleanMasterReacquireAtByContext.get(acquisitionContextId) : 0 : this.lastCleanMasterReacquireAt;
      const cooldownReady = nowMs - lastReacquireAt >= effectiveReacquireCooldownMs;
      const canReacquireDuringMidRoll = this.currentChannel === channel && isEligibleForAdReacquire && cooldownReady;
      if (this.currentChannel === channel && (this.channelMasterAcquired || this.channelTimelineEstablished || this.status.isAdActive) && !canReacquireDuringMidRoll && !entry) {
        let skipReason = "timeline-established";
        if (this.status.isAdActive) {
          skipReason = isEligibleForAdReacquire ? "ad-active-cooldown" : "ad-active-uncontaminated-master";
        } else if (allowMidRollReacquire && !cooldownReady) {
          skipReason = "reacquire-cooldown";
        }
        this.#updateStatus({
          cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
          lastCleanMasterSkipReason: skipReason
        });
        return null;
      }
      const allowReacquire = entry ? entry.allowReacquire : canReacquireDuringMidRoll;
      if (!entry && allowReacquire) {
        this.lastCleanMasterReacquireAt = nowMs;
        if (acquisitionContextId) {
          this.#setBoundedMapEntry(this.lastCleanMasterReacquireAtByContext, acquisitionContextId, nowMs, 64);
        }
      }
      if (!entry) {
        const acquisitionId = ++this.cleanMasterAcquisitionSeq;
        this.#updateStatus({
          cleanMasterAttemptsCount: this.status.cleanMasterAttemptsCount + 1,
          lastCleanMasterOutcome: "started",
          lastCleanMasterRejectionReason: null,
          lastCleanMasterCandidateRejections: []
        });
        const promise = this.#runCombinedCleanMasterAcquisition(
          originalUrl,
          channel,
          requestEpoch,
          acquisitionId,
          CLEAN_MASTER_BUDGET_MS,
          cfg,
          { allowReacquire, commitState }
        ).finally(() => {
          this.acquisitionManager.deleteInFlightEntry(inflightKey, promise);
        });
        entry = { acquisitionId, promise, allowReacquire };
        this.acquisitionManager.setInFlightEntry(inflightKey, entry);
      }
      let result;
      if (signal) {
        let onCallerAbort;
        const callerAbortPromise = new Promise((resolve) => {
          onCallerAbort = () => resolve({ callerAborted: true });
          signal.addEventListener("abort", onCallerAbort, { once: true });
        });
        try {
          const raced = await Promise.race([
            entry.promise.then((manifest) => ({ manifest })),
            callerAbortPromise
          ]);
          if (raced?.callerAborted) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            this.#updateStatus({
              cleanMasterCallerCancelledCount: this.status.cleanMasterCallerCancelledCount + 1,
              lastCleanMasterSkipReason: "caller-aborted"
            });
            return null;
          }
          result = raced?.manifest ?? null;
        } finally {
          if (onCallerAbort) signal.removeEventListener("abort", onCallerAbort);
        }
      } else {
        result = await entry.promise;
      }
      if (!result) {
        clearOwnedQualityRestoreCandidate();
        return null;
      }
      const isCompatibleConcurrentCaller = this.channelMasterAcquired && this.establishedMasterAcquisitionId === entry.acquisitionId;
      if (signal?.aborted || requestEpoch !== this.channelEpoch || !this.configStore.get().enabled || !allowReacquire && this.status.isAdActive || !allowReacquire && (this.channelMasterAcquired || this.channelTimelineEstablished) && !isCompatibleConcurrentCaller) {
        clearOwnedQualityRestoreCandidate();
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        if (signal?.aborted) {
          this.#updateStatus({
            cleanMasterCallerCancelledCount: this.status.cleanMasterCallerCancelledCount + 1,
            lastCleanMasterSkipReason: "caller-aborted"
          });
        }
        return null;
      }
      if (commitState && (!this.channelMasterAcquired || allowReacquire)) {
        this.channelMasterAcquired = true;
        this.establishedMasterAcquisitionId = entry.acquisitionId;
        this.contaminatedAcquisitionId = null;
      }
      const qualityRestoreCandidate = this.pendingCleanMasterQualityRestore;
      const qualityRestoreHandoff = Boolean(
        commitState && qualityRestoreCandidate?.channel === channel && qualityRestoreCandidate?.epoch === requestEpoch && qualityRestoreCandidate?.acquisitionId === entry.acquisitionId && qualityRestoreCandidate?.expiresAt > Date.now() && this.status.isDowngradedQuality
      );
      if (qualityRestoreHandoff) {
        this.#recordQualityRestoreHandoff(channel, requestEpoch);
        this.pendingCleanMasterQualityRestore = null;
      }
      this.#updateStatus({
        cleanMasterReturnedCount: this.status.cleanMasterReturnedCount + 1,
        ...commitState ? { cleanMasterDeliveredCount: this.status.cleanMasterDeliveredCount + 1 } : {},
        ...qualityRestoreHandoff ? { qualityRestoreState: "handed-off" } : {}
      });
      return result;
    }
    #commitCleanMasterDiagnostic(requestEpoch, acquisitionId, patch, { terminal = false } = {}) {
      if (requestEpoch !== this.channelEpoch) return false;
      if (acquisitionId < this.cleanMasterAcquisitionSeq) return false;
      if (acquisitionId <= (this.lastTerminalAcquisitionId || 0)) return false;
      if (terminal) {
        this.lastTerminalAcquisitionId = acquisitionId;
      }
      this.#updateStatus(patch);
      return true;
    }
    #createRejectionError(reasonCode, message) {
      const err = new Error(message || reasonCode);
      err.reasonCode = reasonCode;
      return err;
    }
    async #runCombinedCleanMasterAcquisition(originalUrl, channel, requestEpoch, acquisitionId, budgetMs, cfg, { allowReacquire = false, commitState = true } = {}) {
      const startedAt = Date.now();
      const channelSignal = this.channelAbortController.signal;
      if (channelSignal.aborted) {
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: "channel-aborted",
            lastCleanMasterRejectionReason: "channel-aborted"
          },
          { terminal: true }
        );
        return null;
      }
      const raceController = new AbortController();
      const combinedSignal = typeof AbortSignal.any === "function" ? AbortSignal.any([channelSignal, raceController.signal]) : raceController.signal;
      const cleanups = [];
      if (typeof AbortSignal.any !== "function") {
        const forwardAbort = () => raceController.abort();
        channelSignal.addEventListener("abort", forwardAbort, { once: true });
        cleanups.push(() => channelSignal.removeEventListener("abort", forwardAbort));
      }
      let budgetTimer = null;
      let bestVerifiedFallback = null;
      const deadlinePromise = new Promise((resolve) => {
        budgetTimer = setTimeout(() => {
          raceController.abort();
          if (bestVerifiedFallback) {
            resolve(bestVerifiedFallback);
          } else {
            this.#commitCleanMasterDiagnostic(
              requestEpoch,
              acquisitionId,
              {
                lastCleanMasterOutcome: "deadline-exceeded",
                lastCleanMasterRejectionReason: "deadline-exceeded"
              },
              { terminal: true }
            );
            resolve({ timedOut: true });
          }
        }, budgetMs);
      });
      const channelAbortPromise = new Promise((resolve) => {
        const onChannelAbort = () => resolve({ aborted: true });
        channelSignal.addEventListener("abort", onChannelAbort, { once: true });
        cleanups.push(() => channelSignal.removeEventListener("abort", onChannelAbort));
      });
      try {
        const executeCombined = async () => {
          const proxyManifest = await this.tryFetchMasterViaProxy(originalUrl, {
            signal: combinedSignal
          });
          if (proxyManifest !== null) {
            return {
              source: "proxy",
              profileId: "proxy",
              masterManifest: proxyManifest
            };
          }
          if (requestEpoch !== this.channelEpoch) {
            return { staleChannel: true };
          }
          if (channelSignal.aborted) {
            return { channelAborted: true };
          }
          if (!this.configStore.get().enabled) {
            return { disabled: true };
          }
          if (combinedSignal.aborted || Date.now() - startedAt >= budgetMs - 50) {
            return { deadlineExceeded: true };
          }
          const probeProfile = async (profile) => {
            const gqlRes = await this.nativeFetch("https://gql.twitch.tv/gql", {
              method: "POST",
              credentials: "omit",
              headers: {
                "Client-ID": TWITCH_CLIENT_ID,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                operationName: "PlaybackAccessToken_Template",
                query: CLEAN_MASTER_TOKEN_QUERY,
                variables: {
                  login: channel,
                  isLive: true,
                  platform: profile.platform || "web",
                  playerType: profile.playerType
                }
              }),
              signal: combinedSignal
            });
            if (!gqlRes?.ok) {
              throw this.#createRejectionError("gql-http-error", `GQL ${gqlRes?.status}`);
            }
            const gqlJson = await gqlRes.json();
            const tokenObj = gqlJson?.data?.streamPlaybackAccessToken;
            if (!tokenObj?.value || !tokenObj?.signature) {
              throw this.#createRejectionError("no-token", "No anonymous playback token");
            }
            const codecs = extractCodecsFromUrl(originalUrl);
            const usherParams = new URLSearchParams({
              allow_source: "true",
              fast_bread: "true",
              p: String(Math.floor(Math.random() * 1e6)),
              player_backend: "mediaplayer",
              playlist_include_framerate: "true",
              sig: tokenObj.signature,
              token: tokenObj.value
            });
            if (codecs) usherParams.set("supported_codecs", codecs);
            const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${usherParams.toString()}`;
            const masterRes = await this.nativeFetch(usherUrl, {
              method: "GET",
              credentials: "omit",
              signal: combinedSignal
            });
            if (!masterRes?.ok) {
              throw this.#createRejectionError(
                masterRes?.status === 404 ? "usher-404" : "usher-http-error",
                `Usher ${masterRes?.status}`
              );
            }
            const masterText = await masterRes.text();
            if (!masterText || !isMasterPlaylist(masterText)) {
              throw this.#createRejectionError("invalid-master", "Invalid master manifest");
            }
            const effectiveMasterUrl = masterRes.url || usherUrl;
            const guardedMaster = filterMasterCodecs(masterText, { allow2kHevc: cfg.allow2kHevc });
            const parsedMaster = parseMasterRenditions(
              guardedMaster,
              effectiveMasterUrl,
              cfg.preferredQuality
            );
            if (parsedMaster.variants.length === 0) {
              throw this.#createRejectionError("no-playable-variant", "No playable variant");
            }
            const verifiedMediaByUri = /* @__PURE__ */ new Map();
            const verifyMediaUri = async (uri, kind = "video") => {
              const mediaRes = await this.nativeFetch(uri, {
                method: "GET",
                credentials: "omit",
                signal: combinedSignal
              });
              if (!mediaRes?.ok) {
                throw this.#createRejectionError("media-http-error", `Media ${mediaRes?.status}`);
              }
              const mediaText = await mediaRes.text();
              if (!mediaText || !isMediaPlaylist(mediaText)) {
                throw this.#createRejectionError("invalid-media-manifest", "Invalid media manifest");
              }
              const validation = validateMediaPlaylist(mediaText);
              if (!validation.valid) {
                throw this.#createRejectionError(
                  "invalid-media-structure",
                  `Invalid media structure: ${validation.reason}`
                );
              }
              const parsed = parseMediaPlaylist(mediaText);
              if (parsed.segments.length === 0 || parsed.adSegments > 0 || hasAdMarkers(mediaText)) {
                throw this.#createRejectionError(
                  kind === "audio" ? "contaminated-audio-rendition" : "contaminated-video-rendition",
                  "Candidate rendition contains ads or is empty"
                );
              }
              if (kind === "video" && uri) {
                verifiedMediaByUri.set(uri, {
                  url: mediaRes.url || uri,
                  rawText: mediaText,
                  verifiedAt: Date.now(),
                  channel,
                  epoch: requestEpoch,
                  profileId: profile.id,
                  hasExplicitMediaSequence: Boolean(parsed.hasExplicitMediaSequence),
                  mediaSequence: parsed.hasExplicitMediaSequence ? parsed.mediaSequence : null,
                  hasExplicitDiscontinuitySequence: Boolean(parsed.hasExplicitDiscontinuitySequence),
                  discontinuitySequence: parsed.hasExplicitDiscontinuitySequence ? parsed.discontinuitySequence : null
                });
              }
            };
            const candidateVariants = parsedMaster.variants.slice(0, 4);
            const variantChecks = await Promise.allSettled(
              candidateVariants.map(async (variant) => {
                await verifyMediaUri(variant.resolvedUri);
                return variant;
              })
            );
            let verifiedVariants = variantChecks.filter((r) => r.status === "fulfilled").map((r) => r.value);
            if (verifiedVariants.length === 0) {
              const reasons = variantChecks.filter((r) => r.status === "rejected").map((r) => r.reason?.reasonCode || "unexpected-error");
              const uniqueReasons = [...new Set(reasons)];
              const reason = uniqueReasons.length === 1 ? uniqueReasons[0] : "all-candidates-rejected";
              throw this.#createRejectionError(reason, "All candidate renditions failed clean verification");
            }
            const declaredAudioGroups = new Set(
              parsedMaster.mediaTags.filter((m) => m.type === "AUDIO").map((m) => m.groupId).filter(Boolean)
            );
            verifiedVariants = verifiedVariants.filter(
              (v) => !v.audioGroup || declaredAudioGroups.has(v.audioGroup)
            );
            if (verifiedVariants.length === 0) {
              throw this.#createRejectionError(
                "missing-audio-group",
                "All candidate renditions referenced missing audio groups"
              );
            }
            const referencedAudioGroups = new Set(
              verifiedVariants.map((v) => v.audioGroup).filter(Boolean)
            );
            const requiredAudioMedia = parsedMaster.mediaTags.filter(
              (m) => m.type === "AUDIO" && m.uri && (!m.groupId || referencedAudioGroups.size === 0 || referencedAudioGroups.has(m.groupId))
            );
            if (requiredAudioMedia.length > 0) {
              const audioChecks = await Promise.allSettled(
                requiredAudioMedia.map(async (mediaTag) => {
                  await verifyMediaUri(mediaTag.uri, "audio");
                  return mediaTag.groupId;
                })
              );
              const failedAudioGroups = /* @__PURE__ */ new Set();
              let ungroupedAudioFailed = false;
              audioChecks.forEach((res, idx) => {
                if (res.status === "rejected") {
                  const gid = requiredAudioMedia[idx].groupId;
                  if (gid) failedAudioGroups.add(gid);
                  else ungroupedAudioFailed = true;
                }
              });
              if (ungroupedAudioFailed) {
                throw this.#createRejectionError(
                  "contaminated-audio-rendition",
                  "Required external audio rendition failed verification"
                );
              }
              if (failedAudioGroups.size > 0) {
                verifiedVariants = verifiedVariants.filter(
                  (v) => !v.audioGroup || !failedAudioGroups.has(v.audioGroup)
                );
                if (verifiedVariants.length === 0) {
                  throw this.#createRejectionError(
                    "contaminated-audio-rendition",
                    "All candidate renditions depended on unverified audio"
                  );
                }
              }
            }
            const verifiedMaster = buildVerifiedMasterManifest(parsedMaster, verifiedVariants);
            const sortedByQuality = [...verifiedVariants].sort(
              (a, b) => (b.height || 0) - (a.height || 0) || (b.frameRate || 0) - (a.frameRate || 0) || (b.bandwidth || 0) - (a.bandwidth || 0)
            );
            const topVariant = sortedByQuality[0] || null;
            const bestHeight = topVariant?.height || 0;
            const bestFrameRate = topVariant?.frameRate || 0;
            const bestBandwidth = topVariant?.bandwidth || 0;
            const pref = String(cfg.preferredQuality || "chunked").toLowerCase();
            const hasExactPreferred = verifiedVariants.some((v) => v.video === pref);
            const targetMeta = this.sourceQualityMeta;
            const meetsTargetQuality = pref === "chunked" ? targetMeta && targetMeta.height > 0 ? bestHeight >= targetMeta.height && bestFrameRate >= Math.max(0, (targetMeta.frameRate || 0) - 1) : hasExactPreferred && bestHeight >= 1080 : hasExactPreferred;
            return {
              source: "native",
              profileId: profile.id,
              masterManifest: verifiedMaster,
              verifiedVariantCount: verifiedVariants.length,
              bestHeight,
              bestFrameRate,
              bestBandwidth,
              bestResolution: topVariant?.resolution || null,
              bestLabel: topVariant?.video || null,
              hasPreferredQuality: meetsTargetQuality,
              isDowngradedQuality: !meetsTargetQuality && bestHeight > 0,
              verifiedMediaByUri
            };
          };
          const probeNow = Date.now();
          for (const [profileId, expiresAt] of this.contaminatedProfileCooldowns.entries()) {
            if (expiresAt <= probeNow) {
              this.contaminatedProfileCooldowns.delete(profileId);
            }
          }
          for (const [key, entryVal] of this.incompatibleRenditionProfiles.entries()) {
            const exp = typeof entryVal === "number" ? entryVal : entryVal?.expiresAt ?? 0;
            if (exp <= probeNow) {
              this.incompatibleRenditionProfiles.delete(key);
            }
          }
          const preferredProfiles = CLEAN_MASTER_PROFILES.filter(
            (p) => !this.contaminatedProfileCooldowns.has(p.id)
          );
          const profilesToProbe = preferredProfiles.length > 0 ? preferredProfiles : CLEAN_MASTER_PROFILES;
          const incompatibleNow = /* @__PURE__ */ new Set();
          for (const p of profilesToProbe) {
            const entryVal = this.incompatibleRenditionProfiles.get(p.id);
            const exp = typeof entryVal === "number" ? entryVal : entryVal?.expiresAt ?? 0;
            if (exp > probeNow) {
              incompatibleNow.add(p.id);
            }
          }
          const selectQualityAwareResult = () => new Promise((resolve, reject) => {
            const errors = new Array(profilesToProbe.length);
            let remaining = profilesToProbe.length;
            let settled = false;
            let bestDowngraded = null;
            let bestIncompatiblePreferred = null;
            const cleanupGrace = () => {
              combinedSignal.removeEventListener("abort", onAbort);
            };
            const finish = (val) => {
              if (settled) return;
              settled = true;
              cleanupGrace();
              resolve(val);
            };
            const failAll = () => {
              if (settled) return;
              settled = true;
              cleanupGrace();
              if (bestIncompatiblePreferred) {
                resolve(bestIncompatiblePreferred);
              } else if (bestDowngraded) {
                resolve(bestDowngraded);
              } else {
                const agg = new Error("All clean master profiles failed");
                agg.errors = errors;
                reject(agg);
              }
            };
            const onAbort = () => {
              failAll();
            };
            if (combinedSignal.aborted) {
              failAll();
              return;
            }
            combinedSignal.addEventListener("abort", onAbort, { once: true });
            profilesToProbe.forEach((p, idx) => {
              Promise.resolve().then(() => probeProfile(p)).then((res) => {
                remaining -= 1;
                if (res?.profileId && res.source !== "proxy") {
                  this.contaminatedProfileCooldowns.delete(res.profileId);
                }
                if (settled) return;
                if (res.hasPreferredQuality) {
                  if (incompatibleNow.has(res.profileId) && incompatibleNow.size < profilesToProbe.length) {
                    if (!bestIncompatiblePreferred) {
                      bestIncompatiblePreferred = res;
                      bestVerifiedFallback = res;
                    }
                    if (remaining === 0) failAll();
                    return;
                  }
                  finish(res);
                  return;
                }
                if (!bestDowngraded || (res.bestHeight || 0) > (bestDowngraded.bestHeight || 0) || (res.bestHeight || 0) === (bestDowngraded.bestHeight || 0) && (res.bestFrameRate || 0) > (bestDowngraded.bestFrameRate || 0) || (res.bestHeight || 0) === (bestDowngraded.bestHeight || 0) && (res.bestFrameRate || 0) === (bestDowngraded.bestFrameRate || 0) && (res.bestBandwidth || 0) > (bestDowngraded.bestBandwidth || 0) || (res.bestHeight || 0) === (bestDowngraded.bestHeight || 0) && (res.bestFrameRate || 0) === (bestDowngraded.bestFrameRate || 0) && (res.bestBandwidth || 0) === (bestDowngraded.bestBandwidth || 0) && res.verifiedVariantCount > bestDowngraded.verifiedVariantCount) {
                  bestDowngraded = res;
                }
                bestVerifiedFallback = bestIncompatiblePreferred || bestDowngraded;
                if (remaining === 0) failAll();
              }).catch((err) => {
                errors[idx] = err;
                remaining -= 1;
                if (remaining === 0) {
                  failAll();
                }
              });
            });
          });
          try {
            return await selectQualityAwareResult();
          } catch (err) {
            const errors = Array.isArray(err?.errors) ? err.errors : [err];
            const candidateRejections = errors.slice(0, 5).map((e, i) => ({
              profileId: profilesToProbe[i]?.id || "unknown",
              reason: e?.reasonCode || "unexpected-error"
            }));
            const uniqueReasons = [...new Set(candidateRejections.map((c) => c.reason))];
            const rejectionReason = uniqueReasons.length === 1 ? uniqueReasons[0] : "all-candidates-rejected";
            return {
              rejected: true,
              rejectionReason,
              candidateRejections
            };
          }
        };
        const workPromise = executeCombined();
        workPromise.catch(() => {
        });
        const raced = await Promise.race([workPromise, deadlinePromise, channelAbortPromise]);
        raceController.abort();
        if (raced?.timedOut) {
          return null;
        }
        if (raced?.aborted || raced?.channelAborted) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: "channel-aborted",
              lastCleanMasterRejectionReason: "channel-aborted"
            },
            { terminal: true }
          );
          return null;
        }
        if (raced?.staleChannel) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return null;
        }
        if (raced?.disabled) {
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: "skipped",
              lastCleanMasterSkipReason: "disabled",
              lastCleanMasterRejectionReason: "disabled"
            },
            { terminal: true }
          );
          return null;
        }
        if (raced?.deadlineExceeded) {
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: "deadline-exceeded",
              lastCleanMasterRejectionReason: "deadline-exceeded"
            },
            { terminal: true }
          );
          return null;
        }
        if (raced?.rejected) {
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: "all-candidates-rejected",
              lastCleanMasterRejectionReason: raced.rejectionReason,
              lastCleanMasterCandidateRejections: raced.candidateRejections
            },
            { terminal: true }
          );
          return null;
        }
        if (!raced?.masterManifest) {
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: "unexpected-error",
              lastCleanMasterRejectionReason: "unexpected-error"
            },
            { terminal: true }
          );
          return null;
        }
        if (requestEpoch !== this.channelEpoch || !this.configStore.get().enabled || !allowReacquire && (this.channelMasterAcquired || this.channelTimelineEstablished) || !allowReacquire && this.status.isAdActive && this.currentChannel === channel) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: "stale-discarded",
              lastCleanMasterRejectionReason: "stale-acquisition"
            },
            { terminal: true }
          );
          return null;
        }
        if (commitState) {
          this.#indexMasterRenditions(originalUrl, raced.masterManifest);
          if (raced.source === "proxy") {
            this.#commitCleanMasterDiagnostic(
              requestEpoch,
              acquisitionId,
              {
                cleanMasterAcquiredCount: this.status.cleanMasterAcquiredCount + 1,
                lastCleanMasterProfileId: "proxy",
                lastCleanMasterOutcome: "proxy-acquired",
                lastCleanMasterRejectionReason: null,
                lastCleanMasterCandidateRejections: []
              },
              { terminal: true }
            );
          } else if (raced.source === "native") {
            const wasDowngradedQuality = this.status.isDowngradedQuality;
            const needsDecodedQualityConfirmation = wasDowngradedQuality && !raced.isDowngradedQuality;
            if (raced.isDowngradedQuality) {
              if (!this.downgradedQualitySince) this.downgradedQualitySince = Date.now();
              this.downgradePreferredQuality = String(cfg.preferredQuality || "chunked").toLowerCase();
            } else if (!needsDecodedQualityConfirmation) {
              this.downgradedQualitySince = 0;
              this.downgradePreferredQuality = null;
            }
            const stateCommitted = this.#commitCleanMasterDiagnostic(
              requestEpoch,
              acquisitionId,
              {
                activeStage: "stage-2-clean-master",
                activeProfile: raced.profileId,
                lastCleanMasterProfileId: raced.profileId,
                bestAcquiredResolution: raced.bestResolution || null,
                bestAcquiredLabel: raced.bestLabel || null,
                // Finding a full-quality playlist is only a candidate. Keep the
                // downgrade state until the returned master is handed off and the
                // video element proves sustained target-quality decode progress.
                isDowngradedQuality: Boolean(raced.isDowngradedQuality || needsDecodedQualityConfirmation),
                preferredQuality: cfg.preferredQuality || "chunked",
                decodedResolution: this.#getDecodedVideoResolution(),
                ...raced.isDowngradedQuality ? { qualityRestoreState: "waiting" } : needsDecodedQualityConfirmation ? { qualityRestoreState: "candidate-ready" } : { qualityRestoreState: this.status.qualityRestoreState },
                isAdActive: false,
                cleanMasterAcquiredCount: this.status.cleanMasterAcquiredCount + 1,
                cleanMasterVerifiedCount: this.status.cleanMasterVerifiedCount + 1,
                lastCleanMasterOutcome: "acquired",
                lastCleanMasterRejectionReason: null,
                lastCleanMasterCandidateRejections: []
              },
              { terminal: true }
            );
            if (stateCommitted && needsDecodedQualityConfirmation) {
              this.pendingCleanMasterQualityRestore = {
                channel,
                epoch: requestEpoch,
                acquisitionId,
                expiresAt: Date.now() + 4500
              };
            }
            this.logger.info(
              "Stage2N",
              `Acquired clean candidate master (${raced.profileId}, ${raced.verifiedVariantCount} verified rendition(s)) for "${channel}"`
            );
          }
        } else {
          this.pendingVerifiedCleanMaster = {
            channel,
            epoch: requestEpoch,
            source: raced.source,
            profileId: raced.profileId,
            masterManifest: raced.masterManifest,
            verifiedVariantCount: raced.verifiedVariantCount || 0,
            acquisitionId,
            expiresAt: Date.now() + 4500
          };
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              cleanMasterAcquiredCount: this.status.cleanMasterAcquiredCount + 1,
              ...raced.source === "native" ? { cleanMasterVerifiedCount: this.status.cleanMasterVerifiedCount + 1 } : {},
              lastCleanMasterOutcome: raced.source === "proxy" ? "proxy-acquired" : "acquired",
              lastCleanMasterRejectionReason: null,
              lastCleanMasterCandidateRejections: []
            },
            { terminal: true }
          );
        }
        return commitState ? raced.masterManifest : {
          manifest: raced.masterManifest,
          profileId: raced.profileId,
          acquisitionId,
          bestHeight: raced.bestHeight || 0,
          bestFrameRate: raced.bestFrameRate || 0,
          bestResolution: raced.bestResolution || null,
          bestLabel: raced.bestLabel || null,
          verifiedMediaByUri: raced.verifiedMediaByUri || null
        };
      } catch {
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: "unexpected-error",
            lastCleanMasterRejectionReason: "unexpected-error"
          },
          { terminal: true }
        );
        return null;
      } finally {
        if (budgetTimer !== null) clearTimeout(budgetTimer);
        for (const fn of cleanups) fn();
      }
    }
    #identifyPrimaryRendition(primaryUrl, parsedPrimary) {
      const indexed = this.channelRenditionByUrl.get(normalizePlaylistIdentity(primaryUrl)) ?? null;
      if (indexed) {
        return indexed;
      }
      const activeVideo = this.#findPrimaryVideo();
      if (activeVideo?.error) {
        return { hasMediaError: true };
      }
      let embeddedAudioGroup = null;
      let embeddedVideoGroup = null;
      for (const h of parsedPrimary?.headers || []) {
        if (!h.startsWith("#EXT-X-MEDIA:")) continue;
        const typeMatch = h.match(/TYPE=([A-Z0-9-]+)/i);
        const groupMatch = h.match(/GROUP-ID="([^"]+)"/i);
        const kind = typeMatch ? typeMatch[1].toUpperCase() : "";
        if (kind === "AUDIO" && groupMatch?.[1]) {
          embeddedAudioGroup = groupMatch[1];
        } else if (kind === "VIDEO" && groupMatch?.[1]) {
          embeddedVideoGroup = groupMatch[1];
        }
      }
      const liveResolution = activeVideo && Number(activeVideo.readyState || 0) >= 1 && Number(activeVideo.videoWidth || 0) > 0 && Number(activeVideo.videoHeight || 0) > 0 ? `${activeVideo.videoWidth}x${activeVideo.videoHeight}` : null;
      if (!embeddedAudioGroup && !embeddedVideoGroup && !liveResolution) {
        return null;
      }
      const urlCodecs = extractCodecsFromUrl(primaryUrl);
      const codecDetails = parseCodecDetails(urlCodecs);
      return {
        rendition: embeddedVideoGroup ? embeddedVideoGroup.toLowerCase() : null,
        isAudioOnly: Boolean(embeddedAudioGroup && !embeddedVideoGroup && !liveResolution),
        groupId: embeddedAudioGroup || null,
        audioGroup: embeddedAudioGroup || null,
        audio: embeddedAudioGroup || null,
        resolution: liveResolution,
        liveResolution,
        frameRate: null,
        codecs: codecDetails.raw,
        codecDetails,
        indexedFromMaster: false
      };
    }
    #getMediaCapabilityConfiguration(variant) {
      if (!variant?.codecs || !Number.isFinite(variant.width) || variant.width <= 0 || !Number.isFinite(variant.height) || variant.height <= 0 || !Number.isFinite(variant.frameRate) || variant.frameRate <= 0 || !Number.isFinite(variant.bandwidth) || variant.bandwidth <= 0) return null;
      const details = variant.codecDetails || parseCodecDetails(variant.codecs);
      const tokens = variant.codecs.split(",").map((token) => token.trim()).filter(Boolean);
      const videoCodec = tokens.find((token) => /^(avc1|avc3|hev1|hvc1|av01|vp09)/i.test(token));
      const audioCodec = tokens.find((token) => /^(mp4a|opus|ac-3|ec-3|flac)/i.test(token));
      if (!videoCodec || !details.videoFamily || details.videoFamily === "unknown") return null;
      const configuration = {
        type: "media-source",
        video: {
          contentType: `video/mp4; codecs="${videoCodec.toLowerCase()}"`,
          width: variant.width,
          height: variant.height,
          bitrate: variant.bandwidth,
          framerate: variant.frameRate
        }
      };
      if (audioCodec) configuration.audio = { contentType: `audio/mp4; codecs="${audioCodec.toLowerCase()}"` };
      return configuration;
    }
    #setMediaCapabilityCache(key, state) {
      const ttl = state === "unknown" ? MEDIA_CAPABILITY_UNKNOWN_TTL_MS : MEDIA_CAPABILITY_CACHE_TTL_MS;
      this.mediaCapabilityCache.delete(key);
      this.mediaCapabilityCache.set(key, { state, expiresAt: Date.now() + ttl });
      while (this.mediaCapabilityCache.size > MEDIA_CAPABILITY_CACHE_LIMIT) {
        this.mediaCapabilityCache.delete(this.mediaCapabilityCache.keys().next().value);
      }
    }
    #queryMediaCapability(key, configuration, mediaCapabilities, generation, generationDeadline) {
      const cached = this.mediaCapabilityCache.get(key);
      if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.state);
      if (cached) this.mediaCapabilityCache.delete(key);
      const existing = this.mediaCapabilityInFlight.get(key);
      if (existing) return existing.promise;
      const circuit = this.mediaCapabilityCircuit;
      let circuitProbe = false;
      if (circuit.state === "open") {
        if (Date.now() - circuit.openedAt < MEDIA_CAPABILITY_CIRCUIT_OPEN_MS || circuit.probeInFlight || this.mediaCapabilityNativeInFlight >= MEDIA_CAPABILITY_MAX_IN_FLIGHT || this.mediaCapabilityLogicalSlots >= MEDIA_CAPABILITY_MAX_IN_FLIGHT) {
          this.#setMediaCapabilityCache(key, "unknown");
          return Promise.resolve("unknown");
        }
        circuit.state = "half-open";
        circuit.probeInFlight = true;
        circuitProbe = true;
      } else if (circuit.state === "half-open") {
        this.#setMediaCapabilityCache(key, "unknown");
        return Promise.resolve("unknown");
      }
      if (this.mediaCapabilityNativeInFlight >= MEDIA_CAPABILITY_MAX_IN_FLIGHT || this.mediaCapabilityLogicalSlots >= MEDIA_CAPABILITY_MAX_IN_FLIGHT) {
        this.#setMediaCapabilityCache(key, "unknown");
        return Promise.resolve("unknown");
      }
      this.mediaCapabilityLogicalSlots += 1;
      this.mediaCapabilityNativeInFlight += 1;
      const token = { promise: null, logicalReleased: false, nativeReleased: false, circuitProbe, generation };
      let timeoutId = null;
      let settled = false;
      token.promise = new Promise((resolve) => {
        const releaseLogicalSlot = () => {
          if (token.logicalReleased) return;
          token.logicalReleased = true;
          this.mediaCapabilityLogicalSlots = Math.max(0, this.mediaCapabilityLogicalSlots - 1);
        };
        const releaseNativeSlot = () => {
          if (token.nativeReleased) return;
          token.nativeReleased = true;
          this.mediaCapabilityNativeInFlight = Math.max(0, this.mediaCapabilityNativeInFlight - 1);
        };
        const recordCircuitOutcome = (state, timedOut = false) => {
          if (state === "supported" || state === "unsupported") {
            if (circuitProbe || circuit.state === "half-open") {
              circuit.state = "closed";
              circuit.openedAt = 0;
              circuit.consecutiveFailures = 0;
              circuit.probeInFlight = false;
            } else if (circuit.state === "closed") {
              circuit.consecutiveFailures = 0;
            }
            return;
          }
          circuit.consecutiveFailures += 1;
          if (circuitProbe || timedOut || circuit.consecutiveFailures >= MEDIA_CAPABILITY_CIRCUIT_FAILURE_LIMIT) {
            circuit.state = "open";
            circuit.openedAt = Date.now();
            circuit.probeInFlight = false;
          }
        };
        const finish = (state) => {
          if (settled) return;
          settled = true;
          if (timeoutId !== null) clearTimeout(timeoutId);
          releaseLogicalSlot();
          recordCircuitOutcome(state, state === "unknown");
          if (this.mediaCapabilityGeneration === generation && Date.now() <= generationDeadline) {
            this.#setMediaCapabilityCache(key, state);
          }
          if (this.mediaCapabilityInFlight.get(key) === token) this.mediaCapabilityInFlight.delete(key);
          resolve(state);
        };
        timeoutId = setTimeout(() => {
          finish("unknown");
        }, MEDIA_CAPABILITY_QUERY_TIMEOUT_MS);
        Promise.resolve().then(() => mediaCapabilities.decodingInfo(configuration)).then(
          (result) => {
            releaseNativeSlot();
            if (settled) return;
            finish(result?.supported === true ? "supported" : result?.supported === false ? "unsupported" : "unknown");
          },
          () => {
            releaseNativeSlot();
            if (settled) return;
            finish("unknown");
          }
        );
      });
      this.mediaCapabilityInFlight.set(key, token);
      return token.promise;
    }
    #getMediaCapabilityKey(variant) {
      const configuration = this.#getMediaCapabilityConfiguration(variant);
      return configuration ? JSON.stringify(configuration) : null;
    }
    async #getExplicitlyUnsupportedCodecKeys(parsedMaster, { signal, requestEpoch, configKey } = {}) {
      const mediaCapabilities = globalThis.navigator?.mediaCapabilities;
      const generation = this.mediaCapabilityGeneration;
      if (typeof mediaCapabilities?.decodingInfo !== "function") {
        const cfg = this.configStore.get();
        const currentConfigKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
        return signal?.aborted || requestEpoch !== this.channelEpoch || generation !== this.mediaCapabilityGeneration || configKey && configKey !== currentConfigKey ? null : /* @__PURE__ */ new Set();
      }
      const deadline = Date.now() + MEDIA_CAPABILITY_TOTAL_BUDGET_MS;
      const unsupported = /* @__PURE__ */ new Set();
      const configurations = /* @__PURE__ */ new Map();
      for (const variant of parsedMaster?.variants || []) {
        const configuration = this.#getMediaCapabilityConfiguration(variant);
        if (!configuration) continue;
        const key = JSON.stringify(configuration);
        if (!configurations.has(key)) configurations.set(key, configuration);
      }
      const entries = [...configurations.entries()];
      let nextIndex = 0;
      const worker = async () => {
        while (nextIndex < entries.length && Date.now() < deadline && !signal?.aborted) {
          const [key, configuration] = entries[nextIndex++];
          const state = await this.#queryMediaCapability(key, configuration, mediaCapabilities, generation, deadline);
          if (state === "unsupported") unsupported.add(key);
        }
      };
      const checks = Promise.all(Array.from({ length: Math.min(MEDIA_CAPABILITY_MAX_IN_FLIGHT, entries.length) }, () => worker()));
      let timeoutId = null;
      let removeAbort = null;
      const abortPromise = signal ? new Promise((resolve) => {
        const onAbort = () => resolve("stale");
        if (signal.aborted) onAbort();
        else {
          signal.addEventListener("abort", onAbort, { once: true });
          removeAbort = () => signal.removeEventListener("abort", onAbort);
        }
      }) : new Promise(() => {
      });
      try {
        const state = await Promise.race([
          checks.then(() => "complete"),
          new Promise((resolve) => {
            timeoutId = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
          }),
          abortPromise
        ]);
        const cfg = this.configStore.get();
        const currentConfigKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
        if (state === "stale" || signal?.aborted || requestEpoch !== this.channelEpoch || generation !== this.mediaCapabilityGeneration || configKey && configKey !== currentConfigKey) return null;
      } finally {
        if (timeoutId !== null) clearTimeout(timeoutId);
        removeAbort?.();
      }
      return unsupported;
    }
    #selectCompatibleCleanVariant(primaryRendition, parsedMaster, {
      allowAdaptiveFallback = false,
      allowSafeRenditionSwitch = false,
      unsupportedCodecKeys = null
    } = {}) {
      if (!primaryRendition) {
        return { uri: null, reason: "unidentified-primary-rendition" };
      }
      if (primaryRendition.hasMediaError || this.#findPrimaryVideo()?.error) {
        return { uri: null, reason: "player-error-state" };
      }
      if (primaryRendition.isAudioOnly) {
        if (!primaryRendition.groupId) {
          return { uri: null, reason: "missing-audio-group-id" };
        }
        const audioTag = parsedMaster.mediaTags.find(
          (m) => m.type === "AUDIO" && m.uri && m.groupId === primaryRendition.groupId
        );
        return audioTag?.uri ? { uri: audioTag.uri, reason: null } : { uri: null, reason: "missing-matching-audio-rendition" };
      }
      const declaredAudioGroups = new Set(
        parsedMaster.mediaTags.filter((m) => m.type === "AUDIO").map((m) => m.groupId).filter(Boolean)
      );
      const mismatchCounts = {};
      const bumpMismatch = (reason) => {
        mismatchCounts[reason] = (mismatchCounts[reason] || 0) + 1;
        return false;
      };
      const exactVariant = parsedMaster.variants.find((v) => {
        if (unsupportedCodecKeys?.has(this.#getMediaCapabilityKey(v))) return bumpMismatch("media-capabilities-unsupported");
        const pDet = primaryRendition.codecDetails || parseCodecDetails(primaryRendition.codecs);
        const vDet = v.codecDetails || parseCodecDetails(v.codecs);
        const normCodecs = (raw) => String(raw || "").toLowerCase().replace(/\s+/g, "");
        const candidateFps = Number.isFinite(v.frameRate) ? v.frameRate : inferFrameRateFromRenditionLabel(v.video);
        const hasStrictVideoEquivalence = Boolean(
          primaryRendition.resolution && v.resolution && primaryRendition.resolution === v.resolution && primaryRendition.codecs && v.codecs && normCodecs(primaryRendition.codecs) === normCodecs(v.codecs) && pDet.videoFamily && pDet.videoFamily !== "unknown" && pDet.videoFamily === vDet.videoFamily && Boolean(pDet.audioFamily) === Boolean(vDet.audioFamily) && (!pDet.audioFamily || pDet.audioFamily === vDet.audioFamily) && Number.isFinite(primaryRendition.frameRate) && Number.isFinite(candidateFps) && Math.abs(candidateFps - primaryRendition.frameRate) <= 1
        );
        if (primaryRendition.rendition) {
          const expectedLabel = String(primaryRendition.rendition).toLowerCase();
          if (v.video !== expectedLabel && !hasStrictVideoEquivalence) {
            return bumpMismatch("video-label");
          }
        } else if (primaryRendition.liveResolution) {
          if (!v.resolution || v.resolution !== primaryRendition.liveResolution) {
            return bumpMismatch("resolution");
          }
        } else {
          return bumpMismatch("missing-identifier");
        }
        if (primaryRendition.resolution) {
          if (!v.resolution || v.resolution !== primaryRendition.resolution) {
            return bumpMismatch("resolution");
          }
        }
        if (primaryRendition.frameRate !== null && primaryRendition.frameRate !== void 0) {
          if (candidateFps === null || candidateFps === void 0) {
            return bumpMismatch("frame-rate-missing");
          }
          if (Math.abs(candidateFps - primaryRendition.frameRate) > 1) {
            return bumpMismatch("frame-rate");
          }
        }
        const expectedAudioGroup = primaryRendition.audioGroup || primaryRendition.audio || null;
        if (primaryRendition.indexedFromMaster && Boolean(expectedAudioGroup) !== Boolean(v.audioGroup)) {
          return bumpMismatch("audio-group-presence");
        }
        if (v.audioGroup && !declaredAudioGroups.has(v.audioGroup)) {
          return bumpMismatch("audio-group-undeclared");
        }
        if (expectedAudioGroup && v.audioGroup !== expectedAudioGroup) {
          return bumpMismatch("audio-group");
        }
        if (primaryRendition.indexedFromMaster) {
          if (Boolean(primaryRendition.codecs) !== Boolean(v.codecs)) {
            return bumpMismatch("codecs-presence");
          }
          if (primaryRendition.codecs && v.codecs) {
            if (!pDet.videoFamily || pDet.videoFamily === "unknown") return bumpMismatch("codecs-unknown");
            if (pDet.videoFamily !== vDet.videoFamily) return bumpMismatch("codecs-video");
            if (Boolean(pDet.audioFamily) !== Boolean(vDet.audioFamily)) return bumpMismatch("codecs-audio-presence");
            if (pDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) return bumpMismatch("codecs-audio");
          }
        } else {
          if (!v.codecs || !vDet.videoFamily || vDet.videoFamily === "unknown") {
            return bumpMismatch("codecs-missing");
          }
          if (pDet.videoFamily && pDet.videoFamily !== "unknown") {
            if (pDet.videoFamily !== vDet.videoFamily) return bumpMismatch("codecs-video");
            if (pDet.audioFamily && vDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) {
              return bumpMismatch("codecs-audio");
            }
          } else if (vDet.videoFamily !== "avc1" || vDet.audioFamily && vDet.audioFamily !== "mp4a") {
            return bumpMismatch("codecs-non-h264");
          }
        }
        if (v.codecs && vDet.videoFamily && vDet.videoFamily !== "unknown" && typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function") {
          if (!MediaSource.isTypeSupported(`video/mp4; codecs="${v.codecs}"`)) {
            return bumpMismatch("mse-unsupported");
          }
        }
        return true;
      });
      if (exactVariant?.resolvedUri) {
        return {
          uri: exactVariant.resolvedUri,
          reason: null,
          mismatchCounts: null,
          adaptive: false,
          selectedVariant: exactVariant
        };
      }
      if ((allowAdaptiveFallback || allowSafeRenditionSwitch) && !primaryRendition.isAudioOnly) {
        const activeVideo = this.#findPrimaryVideo();
        const decoderInitialized = Boolean(activeVideo && Number(activeVideo.readyState || 0) >= 1);
        const pDet = primaryRendition.codecDetails || parseCodecDetails(primaryRendition.codecs);
        const expectedAudioGroup = primaryRendition.audioGroup || primaryRendition.audio || null;
        const normCodecs = (raw) => String(raw || "").toLowerCase().replace(/\s+/g, "");
        const primaryHeight = Number(primaryRendition.height || String(primaryRendition.resolution || "").split("x")[1] || 0);
        const primaryFrameRate = Number(primaryRendition.frameRate || 0);
        if (allowSafeRenditionSwitch && (!primaryRendition.indexedFromMaster || primaryHeight <= 0 || primaryFrameRate <= 0)) {
          return { uri: null, reason: "unidentified-primary-quality", mismatchCounts };
        }
        const hasMseApi = typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function";
        const hasCanPlayApi = typeof activeVideo?.canPlayType === "function";
        const adaptiveCandidates = parsedMaster.variants.filter((v) => {
          if (unsupportedCodecKeys?.has(this.#getMediaCapabilityKey(v))) return false;
          if (!v.resolvedUri) return false;
          const candFps = Number.isFinite(v.frameRate) ? v.frameRate : inferFrameRateFromRenditionLabel(v.video);
          if (allowSafeRenditionSwitch && (!Number.isFinite(v.height) || v.height <= 0 || !Number.isFinite(candFps) || candFps <= 0)) {
            return false;
          }
          const vDet = v.codecDetails || parseCodecDetails(v.codecs);
          if (!v.codecs || !vDet.videoFamily || vDet.videoFamily === "unknown") {
            return false;
          }
          if (decoderInitialized && primaryRendition.codecs) {
            if (normCodecs(primaryRendition.codecs) !== normCodecs(v.codecs)) return false;
          }
          if (pDet.videoFamily && pDet.videoFamily !== "unknown") {
            if (pDet.videoFamily !== vDet.videoFamily) return false;
          } else if (vDet.videoFamily !== "avc1") {
            return false;
          }
          if (primaryRendition.indexedFromMaster || pDet.audioFamily) {
            if (Boolean(pDet.audioFamily) !== Boolean(vDet.audioFamily)) return false;
            if (pDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) return false;
          }
          if (primaryRendition.indexedFromMaster && Boolean(expectedAudioGroup) !== Boolean(v.audioGroup)) {
            return false;
          }
          if (v.audioGroup && !declaredAudioGroups.has(v.audioGroup)) {
            return false;
          }
          if (expectedAudioGroup && v.audioGroup !== expectedAudioGroup) {
            return false;
          }
          const mime = `video/mp4; codecs="${v.codecs}"`;
          if (hasMseApi) {
            if (!MediaSource.isTypeSupported(mime)) return false;
          } else if (hasCanPlayApi) {
            const support = activeVideo.canPlayType(mime);
            if (support !== "probably" && support !== "maybe") return false;
          } else {
            return false;
          }
          return true;
        }).sort((a, b) => {
          if (allowSafeRenditionSwitch) {
            const distance = (variant) => {
              const vFps = Number.isFinite(variant.frameRate) ? variant.frameRate : inferFrameRateFromRenditionLabel(variant.video) || 0;
              return Math.abs((variant.height || 0) - primaryHeight) * 100 + Math.abs(vFps - primaryFrameRate);
            };
            return distance(a) - distance(b) || (b.bandwidth || 0) - (a.bandwidth || 0);
          }
          return (b.bandwidth || 0) - (a.bandwidth || 0);
        });
        if (adaptiveCandidates.length > 0) {
          const chosen = adaptiveCandidates[0];
          return {
            uri: chosen.resolvedUri,
            reason: null,
            mismatchCounts: null,
            adaptive: true,
            selectedVariant: chosen,
            adaptiveDetail: {
              fromLabel: primaryRendition.rendition || null,
              fromRes: primaryRendition.resolution || null,
              toLabel: chosen.video || null,
              toRes: chosen.resolution || null,
              toFps: Number.isFinite(chosen.frameRate) ? chosen.frameRate : inferFrameRateFromRenditionLabel(chosen.video)
            }
          };
        }
      }
      return { uri: null, reason: "no-compatible-rendition", mismatchCounts, adaptive: false };
    }
    get verifiedCleanMediaHandoff() {
      if (this._legacyVerifiedCleanMediaHandoff) return this._legacyVerifiedCleanMediaHandoff;
      if (this.verifiedCleanMediaHandoffsByContext?.size === 1) {
        return this.verifiedCleanMediaHandoffsByContext.values().next().value || null;
      }
      return null;
    }
    set verifiedCleanMediaHandoff(value) {
      this._legacyVerifiedCleanMediaHandoff = value;
      if (value === null && this.verifiedCleanMediaHandoffsByContext?.size === 1) {
        this.verifiedCleanMediaHandoffsByContext.clear();
      }
    }
    get cleanMediaPreparationInFlight() {
      if (this._legacyCleanMediaPreparationInFlight) return this._legacyCleanMediaPreparationInFlight;
      if (this.cleanMediaPreparationsByContext?.size === 1) {
        return this.cleanMediaPreparationsByContext.values().next().value || null;
      }
      return null;
    }
    set cleanMediaPreparationInFlight(value) {
      this._legacyCleanMediaPreparationInFlight = value;
      if (value === null && this.cleanMediaPreparationsByContext?.size === 1) {
        this.cleanMediaPreparationsByContext.clear();
        this.lastProcessedAdBreakKeyByContext.clear();
        this.cleanHandoffConfirmBaselineByKey.clear();
      }
    }
    #getVerifiedHandoff(contextId = null) {
      if (contextId) return this.verifiedCleanMediaHandoffsByContext.get(contextId) || null;
      return this._legacyVerifiedCleanMediaHandoff;
    }
    setVerifiedHandoff(handoff, contextId = null) {
      return this.#setVerifiedHandoff(handoff, contextId);
    }
    #setVerifiedHandoff(handoff, contextId = null) {
      if (contextId) {
        if (this.verifiedCleanMediaHandoffsByContext.size >= 32 && !this.verifiedCleanMediaHandoffsByContext.has(contextId)) {
          const now = Date.now();
          for (const [key, entry] of this.verifiedCleanMediaHandoffsByContext) {
            const ctx = this.mediaContexts.getContext(key);
            if (!ctx || ctx.invalidated || !entry || entry.expiresAt <= now) {
              this.verifiedCleanMediaHandoffsByContext.delete(key);
            }
          }
          if (this.verifiedCleanMediaHandoffsByContext.size >= 32) {
            return false;
          }
        }
        this.verifiedCleanMediaHandoffsByContext.set(contextId, handoff);
        return true;
      }
      this._legacyVerifiedCleanMediaHandoff = handoff;
      return true;
    }
    #clearVerifiedHandoff(contextId = null, expected = null) {
      if (contextId) {
        if (!expected || this.verifiedCleanMediaHandoffsByContext.get(contextId) === expected) {
          this.verifiedCleanMediaHandoffsByContext.delete(contextId);
        }
        return;
      }
      if (!expected || this._legacyVerifiedCleanMediaHandoff === expected) {
        this._legacyVerifiedCleanMediaHandoff = null;
      }
    }
    async #tryAcquireCleanMidRollMedia(channel, requestEpoch, primaryUrl, parsedPrimary, primaryManifest, cfg, signal, contextId = null) {
      if (!channel || !cfg.enabled || requestEpoch !== this.channelEpoch || signal?.aborted) {
        return null;
      }
      const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      const primaryPlaylistKey = normalizePlaylistIdentity(primaryUrl);
      const cached = this.#getVerifiedHandoff(contextId);
      if (cached) {
        const cacheIsCurrent = cached.channel === channel && cached.epoch === requestEpoch && cached.primaryPlaylistKey === primaryPlaylistKey && cached.configKey === configKey && cached.expiresAt > Date.now() && (cached.acquisitionId == null || cached.acquisitionId === this.establishedMasterAcquisitionId) && (!parsedPrimary.hasExplicitMediaSequence || cached.lastPrimarySequence == null || parsedPrimary.mediaSequence >= cached.lastPrimarySequence);
        if (!cacheIsCurrent) {
          if (cached.channel === channel && cached.epoch === requestEpoch && cached.primaryPlaylistKey === primaryPlaylistKey && cached.configKey === configKey && cached.expiresAt > Date.now() && parsedPrimary.hasExplicitMediaSequence && cached.lastPrimarySequence != null && parsedPrimary.mediaSequence < cached.lastPrimarySequence) {
            return { stale: true };
          }
          this.#clearVerifiedHandoff(contextId, cached);
        } else {
          const refreshGeneration = (cached.refreshGeneration || 0) + 1;
          cached.refreshGeneration = refreshGeneration;
          const refreshController = new AbortController();
          let refreshTimer;
          const hasUsableCachedFallback = (() => {
            if (!cached.lastVerifiedMediaText || (cached.sameSequenceRefreshes || 0) >= 2 || Date.now() - (cached.lastSequenceAdvanceAt || 0) > 6e3) return false;
            const cachedParsed = parseMediaPlaylist(cached.lastVerifiedMediaText);
            if (!cachedParsed?.segments.length || cachedParsed.adSegments > 0) return false;
            return inspectCachedCleanMediaForReuse(
              parsedPrimary,
              cachedParsed,
              Date.now() - (cached.lastVerifiedMediaAt || 0),
              { isPreRoll: cached.isPreRoll }
            ).valid;
          })();
          const refreshTimeoutMs = (() => {
            if (hasUsableCachedFallback) return 250;
            let buf = this.#getBufferAheadSeconds(contextId);
            if (buf === null && contextId && this.#findPrimaryVideo(false, contextId) === null && (this.playerRegistry.getDiagnostics?.()?.activePlayers ?? 0) === 1) {
              buf = this.#getBufferAheadSeconds(null);
            }
            return buf !== null && buf <= 0.1 ? 450 : 250;
          })();
          const refreshTimeout = new Promise((_, reject) => {
            refreshTimer = setTimeout(() => {
              refreshController.abort();
              reject(new Error("clean-refresh-timeout"));
            }, refreshTimeoutMs);
          });
          const refreshSignal = typeof AbortSignal.any === "function" ? AbortSignal.any([refreshController.signal, this.channelAbortController.signal, ...signal ? [signal] : []]) : refreshController.signal;
          try {
            const response = await Promise.race([this.nativeFetch(cached.cleanMediaUrl, {
              method: "GET",
              credentials: "omit",
              signal: refreshSignal
            }), refreshTimeout]);
            if (!response?.ok || response.status !== 200 || refreshSignal.aborted) throw new Error("clean-refresh-http-error");
            const freshUrl = response.url || cached.cleanMediaUrl;
            const freshRaw = await Promise.race([response.text(), refreshTimeout]);
            if (signal?.aborted || this.channelAbortController.signal.aborted || requestEpoch !== this.channelEpoch || this.currentChannel !== channel || this.#getVerifiedHandoff(contextId) !== cached || cached.refreshGeneration !== refreshGeneration) throw new Error("stale-clean-refresh");
            const freshManifest = resolveMediaPlaylistUris(freshRaw, freshUrl);
            const freshValidation = validateMediaPlaylist(freshManifest);
            const freshParsed = parseMediaPlaylist(freshManifest);
            if (!freshValidation.valid || !freshParsed.segments.length || freshParsed.adSegments || hasAdMarkers(freshManifest)) {
              throw new Error("contaminated-clean-refresh");
            }
            if (parsedPrimary.hasExplicitMediaSequence && cached.lastPrimarySequence != null && parsedPrimary.mediaSequence < cached.lastPrimarySequence) throw new Error("stale-primary-sequence");
            let nextSameSequenceRefreshes = cached.sameSequenceRefreshes || 0;
            let nextLastSequenceAdvanceAt = cached.lastSequenceAdvanceAt;
            if (freshParsed.hasExplicitMediaSequence && cached.lastCleanSequence != null) {
              if (freshParsed.mediaSequence < cached.lastCleanSequence) throw new Error("stale-clean-sequence");
              if (freshParsed.mediaSequence === cached.lastCleanSequence) {
                nextSameSequenceRefreshes += 1;
                if (nextSameSequenceRefreshes > 2 || Date.now() - nextLastSequenceAdvanceAt > 6e3) {
                  throw new Error("clean-sequence-not-advancing");
                }
              } else {
                nextSameSequenceRefreshes = 0;
                nextLastSequenceAdvanceAt = Date.now();
              }
            }
            const freshElapsed = checkTwitchElapsedSecsCompatibility(primaryManifest, freshManifest);
            if (freshElapsed.status === "incompatible" && freshElapsed.reason !== "elapsed-secs-mismatch") {
              throw new Error("incompatible-clean-refresh-elapsed");
            }
            if (cached.lastElapsedStatus === "verified" && freshElapsed.status === "unknown") {
              throw new Error("clean-refresh-lost-elapsed-metadata");
            }
            if (!areMediaPlaylistsCompatible(parsedPrimary, freshParsed, freshUrl, primaryManifest, freshManifest, {
              isPreRoll: cached.isPreRoll,
              primaryBaseUrl: primaryUrl
            })) throw new Error("incompatible-clean-refresh");
            if (!cached.isPreRoll && parsedPrimary.hasExplicitDiscontinuitySequence && freshParsed.hasExplicitDiscontinuitySequence && parsedPrimary.discontinuitySequence !== freshParsed.discontinuitySequence) {
              const refreshVideo = this.#findPrimaryVideo(false, this.#getPlaybackContextId(contextId));
              const refreshHasLiveTimeline = Boolean(
                !this.channelSwitchAwaitingLiveMedia && refreshVideo && Number(refreshVideo.currentTime) > 0 && (Number(refreshVideo.readyState) >= 2 || Number(refreshVideo.buffered?.length || 0) > 0)
              );
              if (refreshHasLiveTimeline) {
                const refreshPtsCheck = await this.#probeCrossProfilePtsCompatibility(
                  primaryUrl,
                  parsedPrimary,
                  freshUrl,
                  freshParsed,
                  refreshSignal,
                  { channel, epoch: requestEpoch, profileId: cached.profileId, contextId }
                );
                if (refreshPtsCheck.status === "incompatible") {
                  if (cached.profileId && cached.profileId !== "proxy") {
                    this.contaminatedProfileCooldowns.set(cached.profileId, Date.now() + CLEAN_MASTER_PROFILE_COOLDOWN_MS);
                    this.#clearVerifiedPtsCacheForProfile(channel, requestEpoch, cached.profileId);
                  }
                  throw new Error("incompatible-clean-refresh-pts");
                }
              }
            }
            if (freshElapsed.status === "compatible") cached.lastElapsedStatus = "verified";
            cached.lastPrimarySequence = parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : cached.lastPrimarySequence;
            cached.lastCleanSequence = freshParsed.hasExplicitMediaSequence ? freshParsed.mediaSequence : cached.lastCleanSequence;
            cached.lastVerifiedMediaText = freshManifest;
            cached.lastVerifiedMediaAt = Date.now();
            cached.sameSequenceRefreshes = nextSameSequenceRefreshes;
            cached.lastSequenceAdvanceAt = nextLastSequenceAdvanceAt;
            cached.expiresAt = Date.now() + 12e3;
            const adaptiveSwapNotified = Boolean(cached.adaptiveSwap && !cached.adaptiveSwapDelivered);
            if (adaptiveSwapNotified) cached.adaptiveSwapDelivered = true;
            return {
              mediaText: freshManifest,
              cleanMaster: cached.cleanMaster,
              masterUrl: cached.masterUrl,
              cleanMediaUrl: cached.cleanMediaUrl,
              profileId: cached.profileId,
              acquisitionId: cached.verifiedAcquisitionId ?? cached.acquisitionId,
              isPreRoll: cached.isPreRoll,
              adaptiveSwap: adaptiveSwapNotified,
              adaptiveDetail: cached.adaptiveDetail || null,
              qualityDowngrade: Boolean(cached.qualityDowngrade),
              reused: true,
              independentInitialTimeline: Boolean(cached.independentInitialTimeline),
              lastCleanSequence: cached.lastCleanSequence
            };
          } catch (error) {
            const staleRefresh = error?.message === "stale-clean-refresh" || signal?.aborted || this.channelAbortController.signal.aborted || requestEpoch !== this.channelEpoch || this.currentChannel !== channel || this.#getVerifiedHandoff(contextId) !== cached || cached.refreshGeneration !== refreshGeneration;
            if (staleRefresh) return { stale: true };
            const cachedManifest = cached.lastVerifiedMediaText;
            const cachedAgeMs = Date.now() - (cached.lastVerifiedMediaAt || 0);
            const cachedValidation = cachedManifest ? validateMediaPlaylist(cachedManifest) : null;
            const cachedParsed = cachedManifest ? parseMediaPlaylist(cachedManifest) : null;
            const cachedSafety = cachedParsed ? inspectCachedCleanMediaForReuse(parsedPrimary, cachedParsed, cachedAgeMs, { isPreRoll: cached.isPreRoll }) : { valid: false, reason: "missing-cached-playlist" };
            const canReuseVerifiedMedia = Boolean(
              refreshController.signal.aborted && !signal?.aborted && !this.channelAbortController.signal.aborted && cachedManifest && cachedValidation?.valid && cachedParsed?.segments.length && cachedParsed.adSegments === 0 && !hasAdMarkers(cachedManifest) && cachedSafety.valid && (cached.sameSequenceRefreshes || 0) < 2 && Date.now() - (cached.lastSequenceAdvanceAt || 0) <= 6e3 && areMediaPlaylistsCompatible(parsedPrimary, cachedParsed, cached.cleanMediaUrl, primaryManifest, cachedManifest, {
                isPreRoll: cached.isPreRoll,
                primaryBaseUrl: primaryUrl
              })
            );
            if (canReuseVerifiedMedia) {
              if (parsedPrimary.hasExplicitMediaSequence) {
                cached.lastPrimarySequence = Math.max(cached.lastPrimarySequence ?? parsedPrimary.mediaSequence, parsedPrimary.mediaSequence);
              }
              cached.sameSequenceRefreshes = (cached.sameSequenceRefreshes || 0) + 1;
              this.logger.warn("Stage2N", "Clean-media refresh exceeded its 250ms budget; reused the last verified compatible media playlist", {
                channel,
                contextId,
                reason: error?.message || "clean-refresh-timeout",
                cachedAgeMs,
                cachedMaxAgeMs: cachedSafety.maxAgeMs || null,
                cachedSafetyReason: cachedSafety.reason,
                primaryMediaSequence: parsedPrimary.mediaSequence,
                cleanMediaSequence: cachedParsed.mediaSequence,
                boundedSameSequenceRefreshes: cached.sameSequenceRefreshes
              });
              return {
                mediaText: cachedManifest,
                cleanMaster: cached.cleanMaster,
                masterUrl: cached.masterUrl,
                cleanMediaUrl: cached.cleanMediaUrl,
                profileId: cached.profileId,
                acquisitionId: cached.verifiedAcquisitionId ?? cached.acquisitionId,
                isPreRoll: cached.isPreRoll,
                adaptiveSwap: false,
                adaptiveDetail: cached.adaptiveDetail || null,
                qualityDowngrade: Boolean(cached.qualityDowngrade),
                reused: true,
                independentInitialTimeline: Boolean(cached.independentInitialTimeline),
                lastCleanSequence: cached.lastCleanSequence,
                cacheReuse: true
              };
            }
            if (this.#getVerifiedHandoff(contextId) === cached && cached.refreshGeneration === refreshGeneration) {
              this.#clearVerifiedHandoff(contextId, cached);
              const stalePrep = contextId ? this.cleanMediaPreparationsByContext.get(contextId) : this._legacyCleanMediaPreparationInFlight;
              if (stalePrep?.completedAt != null) {
                if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === stalePrep) {
                  this.cleanMediaPreparationsByContext.delete(contextId);
                } else if (!contextId && this._legacyCleanMediaPreparationInFlight === stalePrep) {
                  this._legacyCleanMediaPreparationInFlight = null;
                }
              }
            }
          } finally {
            clearTimeout(refreshTimer);
          }
        }
      }
      const deadlineController = new AbortController();
      const budgetTimer = setTimeout(() => deadlineController.abort(), 2e3);
      const channelSignal = this.channelAbortController.signal;
      const cleanups = [];
      const combinedSignal = typeof AbortSignal.any === "function" ? AbortSignal.any(signal ? [channelSignal, deadlineController.signal, signal] : [channelSignal, deadlineController.signal]) : deadlineController.signal;
      if (typeof AbortSignal.any !== "function") {
        const forwardAbort = () => deadlineController.abort();
        channelSignal.addEventListener("abort", forwardAbort, { once: true });
        cleanups.push(() => channelSignal.removeEventListener("abort", forwardAbort));
        if (signal) {
          signal.addEventListener("abort", forwardAbort, { once: true });
          cleanups.push(() => signal.removeEventListener("abort", forwardAbort));
        }
      }
      const raceWithAbort = (promise) => {
        if (combinedSignal.aborted) return Promise.reject(new Error("Aborted"));
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("Aborted"));
          combinedSignal.addEventListener("abort", onAbort, { once: true });
          Promise.resolve(promise).then(
            (val) => {
              combinedSignal.removeEventListener("abort", onAbort);
              resolve(val);
            },
            (err) => {
              combinedSignal.removeEventListener("abort", onAbort);
              reject(err);
            }
          );
        });
      };
      try {
        const masterUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8`;
        const acquired = await raceWithAbort(
          this.tryAcquireCleanMaster(masterUrl, {
            signal: combinedSignal,
            allowMidRollReacquire: true,
            commitState: false,
            contextId
          })
        );
        const cleanMaster = typeof acquired === "string" ? acquired : acquired?.manifest;
        if (!cleanMaster && requestEpoch === this.channelEpoch && !combinedSignal.aborted) {
          const reason = this.status.lastCleanMasterRejectionReason || this.status.lastCleanMasterSkipReason || "clean-master-unavailable";
          this.#updateStatus({ lastMidRollCleanMediaReason: reason, lastMidRollMismatchCounts: null });
          this.logger.warn("Stage2N", "No clean master candidate was available for the active ad playlist; original-playlist fallback remains active", {
            channel,
            contextId,
            reason,
            candidateRejections: this.status.lastCleanMasterCandidateRejections || [],
            cleanMasterSkipReason: this.status.lastCleanMasterSkipReason || null,
            reacquireCooldownRemainingMs: Math.max(0, CLEAN_MASTER_REACQUIRE_COOLDOWN_MS - (Date.now() - (contextId ? this.lastCleanMasterReacquireAtByContext.get(contextId) ?? 0 : this.lastCleanMasterReacquireAt))),
            acquisitionInFlight: Boolean(this.acquisitionManager.getInFlightEntry(`${channel}:${requestEpoch}`)),
            masterContaminated: this.establishedMasterAcquisitionId !== null && this.contaminatedAcquisitionId === this.establishedMasterAcquisitionId,
            playerIds: contextId ? [...this.mediaContexts.getContext(contextId)?.playerIds || []] : [],
            mediaState: contextId ? this.mediaContexts.getContext(contextId)?.stateMachine?.state || null : null,
            bufferAheadSeconds: this.#getBufferAheadSeconds(contextId)
          });
          return null;
        }
        if (!cleanMaster || requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
          return null;
        }
        this.playerRegistry.scan();
        const activeMediaContext = contextId ? this.mediaContexts.getContext(contextId) : null;
        const contextHasLiveTimeline = activeMediaContext ? activeMediaContext.liveTimelineEstablished === true : this.channelTimelineEstablished;
        const playbackContextId = this.#getPlaybackContextId(contextId);
        const decoderUninitialized = this.#hasUninitializedPlaybackTimeline(playbackContextId);
        const contextHasIndependentTimeline = Boolean(activeMediaContext);
        const channelSwitchHasEmptyBuffer = this.channelSwitchAwaitingLiveMedia && this.#getBufferAheadSeconds(playbackContextId) === 0;
        const isPreRoll = (contextHasIndependentTimeline ? !contextHasLiveTimeline || decoderUninitialized : decoderUninitialized || !contextHasLiveTimeline && this.channelSwitchAwaitingLiveMedia && this.#hasObservedPlaybackTimeline(playbackContextId)) && parsedPrimary.segments.length > 0 && parsedPrimary.adSegments === parsedPrimary.segments.length;
        const parsedMaster = parseMasterRenditions(cleanMaster, masterUrl, cfg.preferredQuality);
        const primaryRendition = this.#identifyPrimaryRendition(primaryUrl, parsedPrimary);
        const unsupportedCodecKeys = await this.#getExplicitlyUnsupportedCodecKeys(parsedMaster, { signal: combinedSignal, requestEpoch, configKey });
        if (unsupportedCodecKeys === null || requestEpoch !== this.channelEpoch || combinedSignal.aborted) return null;
        const hasKnownPlaybackElement = Boolean(this.#findPrimaryVideo(false, playbackContextId));
        const allowAdaptivePreRoll = isPreRoll && (decoderUninitialized || channelSwitchHasEmptyBuffer);
        const wdSafeModeActive = this.recoveryManager.isSafeModeActive(
          this.#getWatchdogContextKey(playbackContextId),
          requestEpoch
        );
        const selection = this.#selectCompatibleCleanVariant(primaryRendition, parsedMaster, {
          // A quality-changing decoder reset with codec-profile relaxation is only
          // safe when we can prove no frames or buffered media entered the element.
          // When a real playback element is present and initialized on refresh
          // pre-roll, safe rendition switching permits same-codec lower-resolution
          // clean variants (enforcing exact normalized codecs, audio group, and MSE).
          // Under Safe Mode, avoid speculative adaptive quality downgrades.
          allowAdaptiveFallback: allowAdaptivePreRoll && !wdSafeModeActive,
          allowSafeRenditionSwitch: !isPreRoll || !allowAdaptivePreRoll && hasKnownPlaybackElement && Boolean(primaryRendition?.indexedFromMaster),
          unsupportedCodecKeys
        });
        const recordMidRollRejection = (reason, { clearPending = false, profileId = null, markContaminated = false, rotateProfile = false, cooldownMs = CLEAN_MASTER_PROFILE_COOLDOWN_MS, mismatchCounts = null, timelineEvidence = null } = {}) => {
          if (requestEpoch !== this.channelEpoch) return;
          if (clearPending) {
            this.pendingVerifiedCleanMaster = null;
          }
          if ((markContaminated || rotateProfile) && profileId && profileId !== "proxy") {
            const rejectNow = Date.now();
            for (const [id, expiresAt] of this.contaminatedProfileCooldowns.entries()) {
              if (expiresAt <= rejectNow) {
                this.contaminatedProfileCooldowns.delete(id);
              }
            }
            this.contaminatedProfileCooldowns.set(profileId, rejectNow + cooldownMs);
            const hasRemainingUntriedProfiles = CLEAN_MASTER_PROFILES.some(
              (p) => !this.contaminatedProfileCooldowns.has(p.id)
            );
            if (hasRemainingUntriedProfiles) {
              if (contextId) this.lastCleanMasterReacquireAtByContext.set(contextId, 0);
              else this.lastCleanMasterReacquireAt = 0;
            }
          }
          this.#updateStatus({
            lastMidRollCleanMediaReason: reason,
            lastMidRollMismatchCounts: mismatchCounts ? { ...mismatchCounts } : null,
            cleanMasterRejectedAfterAcquireCount: this.status.cleanMasterRejectedAfterAcquireCount + 1
          });
          this.logger.warn("Stage2N", "Clean media candidate rejected before handoff", {
            channel,
            contextId,
            reason,
            profileId,
            mismatchCounts: mismatchCounts ? { ...mismatchCounts } : null,
            ...timelineEvidence ? { timelineEvidence } : {}
          });
        };
        const acquiredProfileId2 = typeof acquired === "object" ? acquired.profileId : null;
        const primaryRenditionSig = primaryRendition ? `${primaryRendition.rendition || ""}|${primaryRendition.resolution || ""}|${primaryRendition.frameRate ?? ""}|${primaryRendition.codecs || ""}` : "unidentified";
        if (acquiredProfileId2) {
          const prevIncompat = this.incompatibleRenditionProfiles.get(acquiredProfileId2);
          if (prevIncompat && typeof prevIncompat === "object" && prevIncompat.renditionSig !== primaryRenditionSig) {
            this.incompatibleRenditionProfiles.delete(acquiredProfileId2);
          }
        }
        if (!selection.uri) {
          if (acquiredProfileId2 && acquiredProfileId2 !== "proxy" && (selection.reason === "no-compatible-rendition" || selection.reason === "unidentified-primary-quality")) {
            const rejectNow = Date.now();
            for (const [id, entryVal] of this.incompatibleRenditionProfiles.entries()) {
              const exp = typeof entryVal === "number" ? entryVal : entryVal?.expiresAt ?? 0;
              if (exp <= rejectNow) this.incompatibleRenditionProfiles.delete(id);
            }
            this.incompatibleRenditionProfiles.set(acquiredProfileId2, {
              expiresAt: rejectNow + 6e3,
              renditionSig: primaryRenditionSig
            });
            const hasUntriedProfiles = CLEAN_MASTER_PROFILES.some((p) => {
              const contamExp = this.contaminatedProfileCooldowns.get(p.id) ?? 0;
              const incompatEntry = this.incompatibleRenditionProfiles.get(p.id);
              const incompatExp = typeof incompatEntry === "number" ? incompatEntry : incompatEntry?.expiresAt ?? 0;
              const incompatMatches = typeof incompatEntry === "number" || incompatEntry?.renditionSig === primaryRenditionSig;
              return contamExp <= rejectNow && (!incompatMatches || incompatExp <= rejectNow);
            });
            if (hasUntriedProfiles) {
              if (contextId) this.lastCleanMasterReacquireAtByContext.set(contextId, 0);
              else this.lastCleanMasterReacquireAt = 0;
            }
          }
          recordMidRollRejection(selection.reason, {
            clearPending: true,
            profileId: acquiredProfileId2,
            mismatchCounts: selection.mismatchCounts
          });
          this.logger.debug("Stage2N", "Clean mid-roll/pre-roll skipped: incompatible or unidentified rendition", {
            channel,
            reason: selection.reason,
            ...selection.mismatchCounts ? { mismatchCounts: selection.mismatchCounts } : {}
          });
          return null;
        }
        const probedMedia = typeof acquired === "object" ? acquired.verifiedMediaByUri?.get(selection.uri) : null;
        const reuseNowMs = Date.now();
        const probedSequenceCompatible = !(parsedPrimary.hasExplicitMediaSequence && probedMedia?.hasExplicitMediaSequence && Number.isFinite(probedMedia.mediaSequence) && probedMedia.mediaSequence < parsedPrimary.mediaSequence - 32);
        const probedDiscCompatible = !(parsedPrimary.hasExplicitDiscontinuitySequence && probedMedia?.hasExplicitDiscontinuitySequence && probedMedia.discontinuitySequence !== parsedPrimary.discontinuitySequence);
        const canReuseProbedMedia = Boolean(
          probedMedia?.rawText && probedMedia.channel === channel && probedMedia.epoch === requestEpoch && probedMedia.profileId === acquiredProfileId2 && Number.isFinite(probedMedia.verifiedAt) && probedMedia.verifiedAt <= reuseNowMs && reuseNowMs - probedMedia.verifiedAt <= 2e3 && probedSequenceCompatible && probedDiscCompatible
        );
        const evictProbedMedia = () => {
          if (typeof acquired === "object" && acquired.verifiedMediaByUri) {
            acquired.verifiedMediaByUri.delete(selection.uri);
          }
        };
        let effectiveMediaUrl;
        let rawMediaText;
        if (canReuseProbedMedia) {
          effectiveMediaUrl = probedMedia.url || selection.uri;
          rawMediaText = probedMedia.rawText;
        } else {
          const res = await raceWithAbort(
            this.nativeFetch(selection.uri, {
              method: "GET",
              credentials: "omit",
              signal: combinedSignal
            })
          );
          if (!res?.ok || requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
            evictProbedMedia();
            recordMidRollRejection("media-http-error", {
              clearPending: true,
              profileId: acquiredProfileId2,
              rotateProfile: true,
              cooldownMs: 1e4
            });
            return null;
          }
          effectiveMediaUrl = res.url || selection.uri;
          rawMediaText = await raceWithAbort(res.text());
        }
        if (!rawMediaText || !isMediaPlaylist(rawMediaText) || requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
          evictProbedMedia();
          recordMidRollRejection("invalid-media-manifest", {
            clearPending: true,
            profileId: acquiredProfileId2,
            rotateProfile: true,
            cooldownMs: 15e3
          });
          return null;
        }
        const resolvedMediaText = resolveMediaPlaylistUris(rawMediaText, effectiveMediaUrl);
        const validation = validateMediaPlaylist(resolvedMediaText);
        if (!validation.valid) {
          evictProbedMedia();
          recordMidRollRejection("invalid-media-structure", {
            clearPending: true,
            profileId: acquiredProfileId2,
            rotateProfile: true,
            cooldownMs: 15e3
          });
          return null;
        }
        const parsedClean = parseMediaPlaylist(resolvedMediaText);
        if (parsedClean.segments.length === 0 || parsedClean.adSegments > 0 || hasAdMarkers(resolvedMediaText)) {
          evictProbedMedia();
          recordMidRollRejection("contaminated-candidate-media", {
            clearPending: true,
            profileId: acquiredProfileId2,
            markContaminated: true
          });
          return null;
        }
        const standardTimelineCompatible = areMediaPlaylistsCompatible(
          parsedPrimary,
          parsedClean,
          effectiveMediaUrl,
          primaryManifest,
          resolvedMediaText,
          { isPreRoll, primaryBaseUrl: primaryUrl }
        );
        const boundProbeVideo = this.#findPrimaryVideo(false, playbackContextId);
        let fallbackProbeVideo = boundProbeVideo;
        if (!fallbackProbeVideo && playbackContextId) {
          this.playerRegistry.scan();
          if ((this.playerRegistry.getDiagnostics?.()?.activePlayers ?? 0) === 1) {
            fallbackProbeVideo = this.#findPrimaryVideo(false, null);
          }
        }
        const isLiveVideoElement = (videoEl) => Boolean(
          !this.channelSwitchAwaitingLiveMedia && videoEl && Number(videoEl.currentTime) > 0 && (Number(videoEl.readyState) >= 2 || Number(videoEl.buffered?.length || 0) > 0)
        );
        const hasBoundLiveVideoTimeline = isLiveVideoElement(boundProbeVideo);
        const hasLiveVideoTimeline = isLiveVideoElement(fallbackProbeVideo);
        let timelineVerificationStatus = "verified";
        let timelineVerificationReason = "elapsed-secs-verified";
        if (standardTimelineCompatible && hasLiveVideoTimeline && (!isPreRoll || !decoderUninitialized)) {
          const elapsedPreCheck = checkTwitchElapsedSecsCompatibility(primaryManifest, resolvedMediaText);
          const ptsCheck = await this.#probeCrossProfilePtsCompatibility(
            primaryUrl,
            parsedPrimary,
            effectiveMediaUrl,
            parsedClean,
            combinedSignal,
            { channel, epoch: requestEpoch, profileId: acquiredProfileId2, contextId }
          );
          if (requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            return null;
          }
          if (ptsCheck.status === "incompatible") {
            const tlWdKey = this.#getWatchdogContextKey(playbackContextId);
            if (tlWdKey) {
              this.recoveryManager.recordWatchdogSignal({
                contextId: tlWdKey,
                channelEpoch: requestEpoch,
                trigger: "recurring-timeline-incompatibility",
                action: ptsCheck.reason || "segment-pts-epoch-mismatch"
              });
              this.#syncWatchdogStatus();
            }
            this.#clearVerifiedPtsCacheForProfile(channel, requestEpoch, acquiredProfileId2);
            evictProbedMedia();
            recordMidRollRejection(ptsCheck.reason || "segment-pts-epoch-mismatch", {
              clearPending: true,
              profileId: acquiredProfileId2,
              rotateProfile: true,
              cooldownMs: 15e3,
              timelineEvidence: {
                rejectionReason: ptsCheck.reason || "segment-pts-epoch-mismatch",
                elapsedEvidenceStatus: elapsedPreCheck.status,
                trackKind: ptsCheck.trackKind || null,
                wrapped: Boolean(ptsCheck.wrapped),
                primaryPtsSec: ptsCheck.primaryPtsSec ?? null,
                cleanPtsSec: ptsCheck.cleanPtsSec ?? null,
                ptsDeltaSeconds: ptsCheck.ptsDeltaSeconds ?? null
              }
            });
            return null;
          }
          if (ptsCheck.status === "unknown") {
            const discMismatch = Boolean(
              parsedPrimary.hasExplicitDiscontinuitySequence && parsedClean.hasExplicitDiscontinuitySequence && parsedPrimary.discontinuitySequence !== parsedClean.discontinuitySequence
            );
            const hasPriorDisjointGap = Boolean(this.handledDisjointGapSignatures?.size > 0);
            const riskyUnknownFallback = Boolean(
              elapsedPreCheck.status === "unknown" || elapsedPreCheck.status === "incompatible" || elapsedPreCheck.adjustedViaAnchor === true || discMismatch || hasPriorDisjointGap
            );
            if (hasBoundLiveVideoTimeline && riskyUnknownFallback || !hasBoundLiveVideoTimeline && (discMismatch || hasPriorDisjointGap || elapsedPreCheck.adjustedViaAnchor === true)) {
              timelineVerificationStatus = "unknown";
              timelineVerificationReason = ptsCheck.reason || "pts-probe-unknown";
              const bufferAheadForUnknown = this.#getBufferAheadSeconds(playbackContextId);
              evictProbedMedia();
              recordMidRollRejection("timeline-verification-unknown", {
                clearPending: true,
                profileId: acquiredProfileId2,
                rotateProfile: true,
                cooldownMs: 15e3,
                timelineEvidence: {
                  rejectionReason: "timeline-verification-unknown",
                  timelineVerificationStatus,
                  timelineVerificationReason,
                  elapsedEvidenceStatus: elapsedPreCheck.status,
                  adjustedViaAnchor: Boolean(elapsedPreCheck.adjustedViaAnchor),
                  discMismatch,
                  hasPriorDisjointGap,
                  bufferAheadSeconds: bufferAheadForUnknown
                }
              });
              return null;
            }
            timelineVerificationStatus = "elapsed-secs-only";
            timelineVerificationReason = ptsCheck.reason || "pts-probe-unavailable";
          } else {
            timelineVerificationStatus = "verified";
            timelineVerificationReason = ptsCheck.verification || "binary-pts-verified";
          }
        }
        let independentlyVerifiedInitialMedia = null;
        let independentFreshness = { valid: false, reason: "initial-handoff-not-applicable" };
        if (!standardTimelineCompatible && isPreRoll && decoderUninitialized) {
          independentFreshness = inspectFreshIndependentCleanMedia(parsedClean);
          const targetDurationCompatible = parsedPrimary.targetDuration <= 0 || parsedClean.targetDuration <= 0 || Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) <= 2;
          const consistentCleanFormat = cleanPlaylistHasConsistentMediaFormat(parsedClean, effectiveMediaUrl);
          if (independentFreshness.valid && targetDurationCompatible && consistentCleanFormat) {
            independentlyVerifiedInitialMedia = independentFreshness;
            this.logger.info("Stage2N", "Initial ad-only media replaced from an independently fresh clean live window", {
              channel,
              contextId,
              primarySequence: parsedPrimary.mediaSequence,
              cleanSequence: parsedClean.mediaSequence,
              primaryHasPdt: parsedPrimary.segments.some((segment) => Number.isFinite(segment.pdtMs)),
              cleanLiveEdgeAgeMs: independentFreshness.liveEdgeAgeMs,
              cleanLiveEdgeMaxAgeMs: independentFreshness.maxLiveEdgeAgeMs
            });
          }
        }
        if (!standardTimelineCompatible && !independentlyVerifiedInitialMedia) {
          const primaryPdtCount = parsedPrimary.segments.filter((segment) => Number.isFinite(segment.pdtMs)).length;
          const cleanPdtCount = parsedClean.segments.filter((segment) => Number.isFinite(segment.pdtMs)).length;
          const primaryFirst = parsedPrimary.segments[0] || null;
          const cleanFirst = parsedClean.segments[0] || null;
          const primaryLastIndex = parsedPrimary.segments.length - 1;
          const cleanLastIndex = parsedClean.segments.length - 1;
          const primaryFirstPdt = primaryFirst ? getSegmentProgramDateTime(primaryFirst, parsedPrimary.segments, 0) : null;
          const cleanFirstPdt = cleanFirst ? getSegmentProgramDateTime(cleanFirst, parsedClean.segments, 0) : null;
          const primaryLastPdt = primaryLastIndex >= 0 ? getSegmentProgramDateTime(parsedPrimary.segments[primaryLastIndex], parsedPrimary.segments, primaryLastIndex) : null;
          const cleanLastPdt = cleanLastIndex >= 0 ? getSegmentProgramDateTime(parsedClean.segments[cleanLastIndex], parsedClean.segments, cleanLastIndex) : null;
          const pMapTag = primaryFirst ? getEffectiveSegmentTag(parsedPrimary, 0, "#EXT-X-MAP:") : null;
          const cMapTag = cleanFirst ? getEffectiveSegmentTag(parsedClean, 0, "#EXT-X-MAP:") : null;
          const pMap = pMapTag ? extractMapInfo(pMapTag, primaryUrl) : null;
          const cMap = cMapTag ? extractMapInfo(cMapTag, effectiveMediaUrl) : null;
          const pKeyTag = primaryFirst ? getEffectiveSegmentTag(parsedPrimary, 0, "#EXT-X-KEY:") : null;
          const cKeyTag = cleanFirst ? getEffectiveSegmentTag(parsedClean, 0, "#EXT-X-KEY:") : null;
          const pKey = extractKeyInfo(pKeyTag, primaryUrl);
          const cKey = extractKeyInfo(cKeyTag, effectiveMediaUrl);
          const primaryContainer = primaryFirst ? getSegmentContainerExt(primaryFirst.uri) : "";
          const cleanContainer = cleanFirst ? getSegmentContainerExt(resolveManifestUri(cleanFirst.uri, effectiveMediaUrl)) : "";
          const timelineAlignment = {};
          const mixedMidRoll = !isPreRoll && parsedPrimary.adSegments > 0 && parsedPrimary.adSegments < parsedPrimary.segments.length;
          const allAdExtremeSequenceShift = !isPreRoll && parsedPrimary.adSegments === parsedPrimary.segments.length && parsedPrimary.hasExplicitMediaSequence && parsedClean.hasExplicitMediaSequence && (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 32 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32 || parsedPrimary.segments.length > parsedClean.segments.length + 4);
          if (mixedMidRoll || allAdExtremeSequenceShift) {
            hasAlignedLiveTimeline(parsedPrimary, parsedClean, effectiveMediaUrl, {
              includeAllAdPrimaryAnchors: allAdExtremeSequenceShift,
              primaryBaseUrl: primaryUrl,
              diagnostics: timelineAlignment
            });
            if (mixedMidRoll && timelineAlignment.reason === "fewer-than-two-pdt-anchors" && parsedPrimary.adSegments >= 2 && parsedPrimary.segments.length > parsedClean.segments.length + 4) {
              hasAlignedLiveTimeline(parsedPrimary, parsedClean, effectiveMediaUrl, {
                includeAllAdPrimaryAnchors: true,
                primaryBaseUrl: primaryUrl,
                diagnostics: timelineAlignment
              });
            }
          }
          let timelineRejectionReason = timelineAlignment.reason || null;
          const elapsedCheck = checkTwitchElapsedSecsCompatibility(primaryManifest, resolvedMediaText);
          if (!timelineRejectionReason && elapsedCheck.status === "incompatible") {
            timelineRejectionReason = elapsedCheck.reason;
          }
          if (!timelineRejectionReason && (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence)) {
            timelineRejectionReason = "missing-explicit-media-sequence";
          }
          if (!timelineRejectionReason && (parsedPrimary.hasInvalidMediaSequence || parsedClean.hasInvalidMediaSequence || parsedPrimary.hasInvalidDiscontinuitySequence || parsedClean.hasInvalidDiscontinuitySequence)) {
            timelineRejectionReason = "invalid-sequence-metadata";
          }
          if (!timelineRejectionReason && !isPreRoll && parsedPrimary.discontinuitySequence !== parsedClean.discontinuitySequence) {
            timelineRejectionReason = "discontinuity-sequence-base-mismatch";
          }
          if (!timelineRejectionReason && !isPreRoll && !mixedMidRoll && !allAdExtremeSequenceShift && (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 4 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32)) {
            timelineRejectionReason = "media-sequence-outside-bounded-window";
          }
          if (!timelineRejectionReason && parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0 && Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) {
            timelineRejectionReason = "target-duration-diff-exceeds-2-seconds";
          }
          if (!timelineRejectionReason && Boolean(pMapTag) !== Boolean(cMapTag)) timelineRejectionReason = "ext-x-map-presence-mismatch";
          if (!timelineRejectionReason && pMapTag && cMapTag && (!pMap?.uri || !cMap?.uri || !areMapUrisEquivalent(pMap.uri, cMap.uri))) {
            timelineRejectionReason = "ext-x-map-identity-mismatch";
          }
          if (!timelineRejectionReason && pMapTag && cMapTag && pMap?.byteRange !== cMap?.byteRange) {
            timelineRejectionReason = "ext-x-map-byte-range-mismatch";
          }
          if (!timelineRejectionReason && (pKey.method !== cKey.method || pKey.keyFormat !== cKey.keyFormat || pKey.keyFormatVersions !== cKey.keyFormatVersions || pKey.iv !== cKey.iv || pKey.uri && cKey.uri && pKey.uri !== cKey.uri)) {
            timelineRejectionReason = "ext-x-key-method-format-iv-or-key-identity-mismatch";
          }
          if (!timelineRejectionReason && primaryContainer && cleanContainer && primaryContainer !== cleanContainer) {
            timelineRejectionReason = "segment-container-mismatch";
          }
          if (!timelineRejectionReason && Number.isFinite(primaryFirst?.duration) && Number.isFinite(cleanFirst?.duration) && Math.abs(primaryFirst.duration - cleanFirst.duration) > 0.05) {
            timelineRejectionReason = "first-segment-duration-diff-exceeds-50ms";
          }
          const maxPdtSkewMs = isPreRoll ? Math.max(12e3, (parsedPrimary.targetDuration || 2) * 6e3) : Math.max(4e3, (parsedPrimary.targetDuration || 2) * 2e3);
          if (!timelineRejectionReason && Number.isFinite(primaryFirstPdt) && Number.isFinite(cleanFirstPdt) && Math.abs(primaryFirstPdt - cleanFirstPdt) > maxPdtSkewMs) {
            timelineRejectionReason = `first-pdt-skew-exceeds-${maxPdtSkewMs}ms`;
          }
          if (!timelineRejectionReason && (!Number.isFinite(primaryFirstPdt) || !Number.isFinite(cleanFirstPdt))) {
            timelineRejectionReason = "pdt-anchor-missing";
          }
          const timelineDetails = {
            rejectionReason: timelineRejectionReason || "playlist-compatibility-check-failed",
            mediaSequenceOffsetCleanMinusPrimary: parsedClean.hasExplicitMediaSequence && parsedPrimary.hasExplicitMediaSequence ? parsedClean.mediaSequence - parsedPrimary.mediaSequence : null,
            discontinuitySequenceOffsetCleanMinusPrimary: parsedClean.hasExplicitDiscontinuitySequence && parsedPrimary.hasExplicitDiscontinuitySequence ? parsedClean.discontinuitySequence - parsedPrimary.discontinuitySequence : null,
            pdt: {
              primaryTaggedSegments: primaryPdtCount,
              cleanTaggedSegments: cleanPdtCount,
              firstPrimaryMs: Number.isFinite(primaryFirstPdt) ? primaryFirstPdt : null,
              firstCleanMs: Number.isFinite(cleanFirstPdt) ? cleanFirstPdt : null,
              firstSkewMs: Number.isFinite(primaryFirstPdt) && Number.isFinite(cleanFirstPdt) ? primaryFirstPdt - cleanFirstPdt : null,
              lastPrimaryMs: Number.isFinite(primaryLastPdt) ? primaryLastPdt : null,
              lastCleanMs: Number.isFinite(cleanLastPdt) ? cleanLastPdt : null,
              lastSkewMs: Number.isFinite(primaryLastPdt) && Number.isFinite(cleanLastPdt) ? primaryLastPdt - cleanLastPdt : null,
              anchorAlignment: Object.keys(timelineAlignment).length ? timelineAlignment : null
            },
            duration: {
              targetPrimarySeconds: Number.isFinite(parsedPrimary.targetDuration) ? parsedPrimary.targetDuration : null,
              targetCleanSeconds: Number.isFinite(parsedClean.targetDuration) ? parsedClean.targetDuration : null,
              firstPrimarySeconds: Number.isFinite(primaryFirst?.duration) ? primaryFirst.duration : null,
              firstCleanSeconds: Number.isFinite(cleanFirst?.duration) ? cleanFirst.duration : null,
              firstDeltaSeconds: Number.isFinite(primaryFirst?.duration) && Number.isFinite(cleanFirst?.duration) ? primaryFirst.duration - cleanFirst.duration : null
            },
            mediaFormat: {
              primaryContainer,
              cleanContainer,
              containerCompatible: !primaryContainer || !cleanContainer || primaryContainer === cleanContainer,
              primaryRendition: primaryRendition ? {
                label: primaryRendition.label || null,
                resolution: primaryRendition.resolution || null,
                frameRate: Number(primaryRendition.frameRate) || null,
                codecs: primaryRendition.codecs || null
              } : null,
              selectedRendition: selection.selectedVariant ? {
                label: selection.selectedVariant.label || null,
                resolution: selection.selectedVariant.resolution || null,
                frameRate: Number(selection.selectedVariant.frameRate) || null,
                codecs: selection.selectedVariant.codecs || null
              } : null
            },
            initialization: {
              primaryMapPresent: Boolean(pMapTag),
              cleanMapPresent: Boolean(cMapTag),
              mapPresenceCompatible: Boolean(pMapTag) === Boolean(cMapTag),
              mapIdentityCompatible: !pMapTag || !cMapTag || Boolean(pMap?.uri && cMap?.uri && areMapUrisEquivalent(pMap.uri, cMap.uri)),
              mapByteRangeCompatible: !pMapTag || !cMapTag || pMap?.byteRange === cMap?.byteRange,
              primaryMapContainer: pMap?.containerExt || null,
              cleanMapContainer: cMap?.containerExt || null
            },
            encryption: {
              primaryMethod: pKey.method,
              cleanMethod: cKey.method,
              primaryKeyFormat: pKey.keyFormat,
              cleanKeyFormat: cKey.keyFormat,
              primaryKeyFormatVersions: pKey.keyFormatVersions,
              cleanKeyFormatVersions: cKey.keyFormatVersions,
              primaryHasExplicitIv: Boolean(pKey.iv),
              cleanHasExplicitIv: Boolean(cKey.iv),
              keyIdentityCompatible: !pKey.uri || !cKey.uri || pKey.uri === cKey.uri
            },
            player: (() => {
              const video = this.#findPrimaryVideo(false, playbackContextId);
              const entry = video ? this.playerRegistry.getPlayerByElement(video) : null;
              const context = playbackContextId ? this.mediaContexts.getContext(playbackContextId) : null;
              return {
                contextId: playbackContextId || null,
                playerId: entry?.id || null,
                playerState: entry?.stateMachine?.state || null,
                mediaState: context?.stateMachine?.state || null,
                boundPlayerIds: context ? [...context.playerIds] : [],
                contextAdActive: context?.adState?.isAdActive ?? null,
                decoder: video ? {
                  paused: Boolean(video.paused),
                  currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                  readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                  networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                  decodedFrames: this.#getDecodedFrameCount(video),
                  bufferAheadSeconds: this.#getBufferAheadSeconds(playbackContextId),
                  bufferedRangesCount: Number.isInteger(video.buffered?.length) ? video.buffered.length : null
                } : null
              };
            })()
          };
          evictProbedMedia();
          recordMidRollRejection("incompatible-media-timeline", {
            profileId: acquiredProfileId2 || null,
            timelineEvidence: {
              ...timelineDetails,
              elapsedEvidenceStatus: elapsedCheck.status,
              elapsedDiffSeconds: elapsedCheck.diffSeconds,
              isPreRoll,
              contextHasLiveTimeline: activeMediaContext?.liveTimelineEstablished ?? this.channelTimelineEstablished,
              decoderUninitialized,
              primarySegments: parsedPrimary.segments.length,
              primaryAdSegments: parsedPrimary.adSegments,
              primarySequence: parsedPrimary.mediaSequence,
              primaryDiscontinuitySequence: parsedPrimary.discontinuitySequence,
              primaryPdtSegments: primaryPdtCount,
              cleanSegments: parsedClean.segments.length,
              cleanSequence: parsedClean.mediaSequence,
              cleanDiscontinuitySequence: parsedClean.discontinuitySequence,
              cleanPdtSegments: cleanPdtCount,
              independentFreshnessReason: independentFreshness?.reason || null
            }
          });
          return null;
        }
        if (acquiredProfileId2 && acquiredProfileId2 !== "proxy") {
          this.incompatibleRenditionProfiles.delete(acquiredProfileId2);
        }
        if (requestEpoch === this.channelEpoch) {
          this.#updateStatus({
            lastMidRollCleanMediaReason: null,
            lastMidRollMismatchCounts: null,
            ...selection.adaptiveDetail ? { lastAdaptiveSwapDetail: selection.adaptiveDetail } : {}
          });
        }
        if (selection.adaptive && selection.adaptiveDetail) {
          this.logger.info("Stage2N", "Adaptive clean-source rendition switch selected compatible variant", {
            channel,
            ...selection.adaptiveDetail
          });
        }
        const sourceHeight = Number(primaryRendition?.height || String(primaryRendition?.resolution || "").split("x")[1] || 0);
        const sourceFrameRate = Number(primaryRendition?.frameRate || 0);
        const selectedHeight = Number(selection.selectedVariant?.height || 0);
        const selectedFrameRate = Number(
          Number.isFinite(selection.selectedVariant?.frameRate) ? selection.selectedVariant.frameRate : inferFrameRateFromRenditionLabel(selection.selectedVariant?.video) || 0
        );
        return {
          mediaText: resolvedMediaText,
          cleanMediaUrl: selection.uri,
          cleanMaster,
          masterUrl,
          isPreRoll,
          independentInitialTimeline: Boolean(independentlyVerifiedInitialMedia),
          adaptiveSwap: Boolean(selection.adaptive),
          adaptiveDetail: selection.adaptiveDetail || null,
          qualityDowngrade: Boolean(selection.adaptive && sourceHeight > 0 && sourceFrameRate > 0 && selectedHeight > 0 && selectedFrameRate > 0 && (selectedHeight < sourceHeight || selectedFrameRate < sourceFrameRate - 1)),
          profileId: acquiredProfileId2,
          acquisitionId: typeof acquired === "object" ? acquired.acquisitionId : null,
          lastCleanSequence: parsedClean.hasExplicitMediaSequence ? parsedClean.mediaSequence : null,
          timelineVerificationStatus,
          timelineVerificationReason
        };
      } catch (error) {
        if (requestEpoch === this.channelEpoch && !signal?.aborted && !this.channelAbortController.signal.aborted) {
          const reason = error?.reasonCode || error?.message || "unexpected-clean-media-acquisition-error";
          this.#updateStatus({
            lastMidRollCleanMediaReason: reason,
            cleanMasterRejectedAfterAcquireCount: this.status.cleanMasterRejectedAfterAcquireCount + 1
          });
          this.logger.warn("Stage2N", "Clean media acquisition failed before handoff", {
            channel,
            contextId,
            reason
          });
        }
        return null;
      } finally {
        clearTimeout(budgetTimer);
        for (const fn of cleanups) fn();
      }
    }
    #prepareCleanMediaForAd(channel, requestEpoch, primaryUrl, parsedPrimary, primaryManifest, cfg, contextId = null) {
      const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      const preparationKey = `${contextId || channel}|${requestEpoch}|${normalizePlaylistIdentity(primaryUrl)}|${configKey}`;
      const existing = contextId ? this.cleanMediaPreparationsByContext.get(contextId) : this._legacyCleanMediaPreparationInFlight;
      if (existing?.key === preparationKey && (existing.completedAt == null || Date.now() - existing.completedAt <= 4500)) return existing.promise;
      if (existing?.key === preparationKey) {
        if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === existing) this.cleanMediaPreparationsByContext.delete(contextId);
        else if (!contextId && this._legacyCleanMediaPreparationInFlight === existing) this._legacyCleanMediaPreparationInFlight = null;
      }
      if (contextId && this.cleanMediaPreparationsByContext.size >= 32 && !this.cleanMediaPreparationsByContext.has(contextId)) {
        const now = Date.now();
        for (const [preparedContextId, prepared] of this.cleanMediaPreparationsByContext) {
          if (prepared.completedAt != null && now - prepared.completedAt > 4500) {
            this.cleanMediaPreparationsByContext.delete(preparedContextId);
          }
        }
        if (this.cleanMediaPreparationsByContext.size >= 32) {
          return Promise.resolve({ stale: true, reason: "capacity-limit" });
        }
      }
      const cleanLiveGeneration = this.cleanLiveGeneration;
      const contextPlaybackGen = contextId ? this.mediaContexts.getContext(contextId)?.playbackGeneration ?? 0 : 0;
      const preparation = { key: preparationKey, contextId, contextPlaybackGen, promise: null };
      if (contextId) {
        this.cleanMediaPreparationsByContext.set(contextId, preparation);
      } else {
        this._legacyCleanMediaPreparationInFlight = preparation;
      }
      preparation.promise = this.#tryAcquireCleanMidRollMedia(
        channel,
        requestEpoch,
        primaryUrl,
        parsedPrimary,
        primaryManifest,
        cfg,
        void 0,
        contextId
      ).then((result) => {
        if (result?.mediaText) {
          preparation.completedAt = Date.now();
        } else if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === preparation) {
          this.cleanMediaPreparationsByContext.delete(contextId);
        } else if (!contextId && this._legacyCleanMediaPreparationInFlight === preparation) {
          this._legacyCleanMediaPreparationInFlight = null;
        }
        return result;
      }, (error) => {
        if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === preparation) {
          this.cleanMediaPreparationsByContext.delete(contextId);
        } else if (!contextId && this._legacyCleanMediaPreparationInFlight === preparation) {
          this._legacyCleanMediaPreparationInFlight = null;
        }
        throw error;
      });
      preparation.promise.then((result) => {
        try {
          const currentCfg = this.configStore.get();
          const activeCtx = contextId ? this.mediaContexts.getContext(contextId) : null;
          const generationValid = contextId ? Boolean(activeCtx && !activeCtx.invalidated && activeCtx.playbackGeneration === contextPlaybackGen) : this.cleanLiveGeneration === cleanLiveGeneration;
          if (!result?.mediaText || result.reused || requestEpoch !== this.channelEpoch || this.currentChannel !== channel || !generationValid || currentCfg.enabled !== cfg.enabled || `${currentCfg.enabled}|${currentCfg.strictMode}|${currentCfg.noBackupMode}|${currentCfg.allow2kHevc}` !== configKey || this.#getVerifiedHandoff(contextId)) return;
          this.#setVerifiedHandoff({
            channel,
            epoch: requestEpoch,
            contextId,
            primaryPlaylistKey: normalizePlaylistIdentity(primaryUrl),
            cleanMediaUrl: result.cleanMediaUrl,
            cleanMaster: result.cleanMaster,
            masterUrl: result.masterUrl,
            profileId: result.profileId,
            acquisitionId: null,
            verifiedAcquisitionId: result.acquisitionId,
            expiresAt: Date.now() + 12e3,
            lastVerifiedMediaText: result.mediaText,
            lastVerifiedMediaAt: Date.now(),
            lastPrimarySequence: parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : null,
            lastCleanSequence: result.lastCleanSequence,
            sameSequenceRefreshes: 0,
            lastSequenceAdvanceAt: Date.now(),
            isPreRoll: result.isPreRoll,
            independentInitialTimeline: Boolean(result.independentInitialTimeline),
            adaptiveSwap: Boolean(result.adaptiveSwap),
            adaptiveSwapDelivered: false,
            adaptiveDetail: result.adaptiveDetail || null,
            qualityDowngrade: Boolean(result.qualityDowngrade),
            configKey
          }, contextId);
        } catch (error) {
          this.logger.warn("Stage2N", "Could not commit verified clean-media preparation", {
            channel,
            reason: error?.message || "state-commit-failed"
          });
        }
      }, (error) => {
        this.logger.debug("Stage2N", "Early clean-media preparation did not produce a verified handoff", {
          channel,
          reason: error?.message || "acquisition-failed"
        });
      });
      return preparation.promise;
    }
    /**
     * Stage 3 (Master): Applies 2K/HEVC codec filtering when proxy was not used.
     */
    processMasterPlaylist(url, manifest, { signal, workerId = null } = {}) {
      if (signal?.aborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      if (workerId && !this.getWorkerContext(workerId)) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      const cfg = this.configStore.get();
      const channel = extractChannelFromUrl(url) || (workerId ? this.getWorkerContext(workerId)?.channel : null);
      if (!workerId && this.pageChannelAuthoritative && channel && channel !== this.currentChannel && this.retiredPageChannels.has(channel)) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      const isCurrentPageChannel = !workerId && channel && channel === this.currentChannel;
      if (workerId) {
        const workerCtx = this.getWorkerContext(workerId);
        if (workerCtx && workerCtx.channel && channel && workerCtx.channel !== channel) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
      }
      if (channel && !workerId && (!this.currentChannel || !isCurrentPageChannel)) this.#handleChannelChange(channel);
      if (!cfg.enabled || !isMasterPlaylist(manifest)) {
        return manifest;
      }
      this.#updateStatus({
        hlsRequestsDetected: this.status.hlsRequestsDetected + 1,
        hlsPlaylistsRead: this.status.hlsPlaylistsRead + 1
      });
      try {
        const workerChannel = workerId ? this.getWorkerContext(workerId)?.channel : null;
        this.#mapMediaContextFromMaster(url, manifest, channel || workerChannel, workerId);
        this.#indexMasterRenditions(url, manifest);
        const filtered = filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
        if (signal?.aborted) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        this.#updateStatus({
          hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
          lastPlaylistError: false
        });
        return filtered;
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        this.#updateStatus({
          hlsProcessingErrors: this.status.hlsProcessingErrors + 1,
          lastPlaylistError: true
        });
        this.logger.warn("Engine", "Master playlist processing failed; passing through original", {
          channel: this.currentChannel,
          error: err?.message ?? String(err)
        });
        return manifest;
      }
    }
    /**
     * Stage 3 (Media): Safe same-stream ad filtering (Option B+).
     * Strips leading/trailing ad segments only when sequence- and initialization-safe;
     * otherwise preserves the original upstream playlist.
     */
    async processMediaPlaylist(url, manifest, { signal, workerId = null } = {}) {
      if (signal?.aborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      if (workerId && !this.getWorkerContext(workerId)) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      const cfg = this.configStore.get();
      if (!cfg.enabled || !isMediaPlaylist(manifest)) {
        return manifest;
      }
      const mediaCtx = this.#resolveMediaContext(url, workerId);
      let playbackContextId = this.#getPlaybackContextId(mediaCtx?.id || null);
      const workerCtx = workerId ? this.getWorkerContext(workerId) : null;
      const channel = extractChannelFromUrl(url) || mediaCtx?.channel || workerCtx?.channel || this.#getMappedChannel(url);
      if (workerId && !channel) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      if (workerId) {
        if (workerCtx && workerCtx.channel && channel && workerCtx.channel !== channel) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
      }
      if (channel && !mediaCtx && !workerId) this.#handleChannelChange(channel);
      const requestEpoch = this.channelEpoch;
      const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      const nowPreMs = Date.now();
      if (!signal?.aborted && !hasAdMarkers(manifest) && this.lastUnchangedManifest && this.lastUnchangedManifest.url === url && this.lastUnchangedManifest.manifest === manifest && this.lastUnchangedManifest.channel === channel && this.lastUnchangedManifest.epoch === requestEpoch && this.lastUnchangedManifest.configKey === configKey && this.lastUnchangedManifest.isAdActive === this.status.isAdActive && this.lastUnchangedManifest.liveGen === this.cleanLiveGeneration && nowPreMs - this.lastUnchangedManifest.at <= 500) {
        this.#updateStatus({
          unchangedPlaylistHits: this.status.unchangedPlaylistHits + 1,
          hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1
        });
        return this.lastUnchangedManifest.result;
      }
      this.#updateStatus({
        hlsRequestsDetected: this.status.hlsRequestsDetected + 1,
        hlsPlaylistsRead: this.status.hlsPlaylistsRead + 1
      });
      try {
        if (signal?.aborted) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        const parsedPrimary = parseMediaPlaylist(manifest);
        const hasActualAds = hasAdMarkers(manifest) && parsedPrimary.adSegments > 0;
        if (parsedPrimary.hasExplicitMediaSequence && !parsedPrimary.hasInvalidMediaSequence && validateMediaPlaylist(manifest).valid) {
          const sequenceKey = `${mediaCtx?.id || channel || "unknown"}|${requestEpoch}|${normalizePlaylistIdentity(url)}`;
          const previous = this.primarySequenceWatermarks.get(sequenceKey);
          if (previous && (parsedPrimary.mediaSequence < previous.sequence || parsedPrimary.mediaSequence === previous.sequence && previous.clean && hasActualAds)) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            return manifest;
          }
          if (!previous || parsedPrimary.mediaSequence > previous.sequence) {
            if (this.primarySequenceWatermarks.size >= 256) {
              this.primarySequenceWatermarks.delete(this.primarySequenceWatermarks.keys().next().value);
            }
            this.primarySequenceWatermarks.set(sequenceKey, { sequence: parsedPrimary.mediaSequence, clean: !hasActualAds });
          } else if (!hasActualAds && !previous.clean) {
            this.primarySequenceWatermarks.set(sequenceKey, { sequence: parsedPrimary.mediaSequence, clean: true });
          }
        }
        if (mediaCtx) {
          this.mediaContexts.linkMediaToMaster(mediaCtx.id, url);
          if (hasAdMarkers(manifest)) {
            const alreadyInCleanHandoff = Boolean(
              mediaCtx.adState?.activeStage === "stage-2-clean-master" && this.#getVerifiedHandoff(mediaCtx.id)?.deliveryConfirmed === true
            );
            if (!alreadyInCleanHandoff) {
              this.mediaContexts.transitionState(mediaCtx.id, "ad-detected", "media-ad-marker");
              this.mediaContexts.updateAdState(mediaCtx.id, {
                isAdActive: true,
                primaryAdActive: true,
                lastAdSeenTs: Date.now()
              });
              this.#bindContextToPrimaryPlayer(mediaCtx.id);
            } else {
              this.mediaContexts.updateAdState(mediaCtx.id, {
                primaryAdActive: true,
                lastAdSeenTs: Date.now()
              });
            }
          } else {
            this.mediaContexts.transitionState(mediaCtx.id, "live", "media-clean");
            this.mediaContexts.updateAdState(mediaCtx.id, {
              isAdActive: false,
              primaryAdActive: false,
              activeStage: "idle"
            });
            this.#bindContextToPrimaryPlayer(mediaCtx.id);
          }
          playbackContextId = this.#getPlaybackContextId(mediaCtx.id);
        }
        if (parsedPrimary.segments.length > 0 && parsedPrimary.segments.length > parsedPrimary.adSegments) {
          this.channelTimelineEstablished = true;
          this.channelSwitchAwaitingLiveMedia = false;
          if (mediaCtx) mediaCtx.liveTimelineEstablished = true;
        }
        const playlistKey = normalizePlaylistIdentity(url);
        const renditionInfo = this.channelRenditionByUrl.get(playlistKey) ?? null;
        if (!hasActualAds) {
          const nowCleanMs = Date.now();
          if (this.status.isAdActive && this.activeAdContext) {
            if (this.activeAdContext.epoch !== requestEpoch) {
              this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
              return manifest;
            }
            if (renditionInfo?.isAudioOnly) {
              this.#updateStatus({
                hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1
              });
              return manifest;
            }
            if (playlistKey !== this.activeAdContext.playlistKey) {
              const prevCount = this.activeAdContext.cleanConfirmationsByKey.get(playlistKey) ?? 0;
              const nextCount = prevCount + 1;
              this.activeAdContext.cleanConfirmationsByKey.set(playlistKey, nextCount);
              if (nextCount < 2) {
                this.#updateStatus({
                  hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1
                });
                return manifest;
              }
            } else if (parsedPrimary.hasExplicitMediaSequence && this.activeAdContext.lastMediaSequence !== null && parsedPrimary.mediaSequence < this.activeAdContext.lastMediaSequence) {
              this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
              return manifest;
            }
          }
          if (mediaCtx && this.mediaContexts.hasOtherActiveAdContext(mediaCtx.id)) {
            this.mediaContexts.nextPlaybackGeneration(mediaCtx.id);
            this.#updateStatus({
              hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
              hasPlayableSegments: parsedPrimary.segments.length > 0,
              emptyPlaylistCount: this.status.emptyPlaylistCount + (parsedPrimary.segments.length === 0 ? 1 : 0),
              lastPlaylistError: false
            });
            if (parsedPrimary.segments.length > 0) {
              this.startPostAdRecovery(channel, requestEpoch, playbackContextId);
            }
            return manifest;
          }
          if (mediaCtx) {
            this.mediaContexts.nextPlaybackGeneration(mediaCtx.id);
          }
          this.cleanLiveGeneration += 1;
          this.lastUnchangedManifest = null;
          const statusPatch = {
            hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
            hasPlayableSegments: parsedPrimary.segments.length > 0,
            emptyPlaylistCount: this.status.emptyPlaylistCount + (parsedPrimary.segments.length === 0 ? 1 : 0),
            lastPlaylistError: false,
            playbackOutcome: parsedPrimary.segments.length > 0 ? "clean-playlist-only" : "unknown",
            handoffPhase: parsedPrimary.segments.length > 0 && this.status.isAdActive ? "live-playlist-restored" : this.status.handoffPhase
          };
          if (this.status.isAdActive && parsedPrimary.segments.length > 0) {
            this.#clearHoldTimer();
            const liveResumedAfterMs = this.adBreakStartedAt > 0 ? nowCleanMs - this.adBreakStartedAt : 0;
            this.adBreakStartedAt = 0;
            this.firstLiveDuringAdAt = 0;
            this.activeAdPlaylistUrl = null;
            this.activeAdRangeIds.clear();
            this.activeAdContext = null;
            const hadDeliveredCleanHandoff = Boolean(this.#getVerifiedHandoff(playbackContextId)?.deliveryConfirmed);
            if (hadDeliveredCleanHandoff) {
              this.#setBoundedMapEntry(this.lastDeliveredCleanHandoffAtByContext, playbackContextId || "__legacy__", nowCleanMs, 64);
            }
            this.#clearVerifiedHandoff(playbackContextId);
            const endedAdBreakKey = this.activeAdBreakKey || this.lastProcessedAdBreakKey;
            if (endedAdBreakKey && this.activeAdBreakKnownRangeIds.size > 0) {
              this.lastClearedAdBreak = {
                key: endedAdBreakKey,
                channel: channel || "unknown",
                epoch: requestEpoch,
                rangeIds: new Set(this.activeAdBreakKnownRangeIds),
                clearedAt: nowCleanMs
              };
            }
            this.activeAdBreakKey = null;
            this.activeAdBreakKnownRangeIds = /* @__PURE__ */ new Set();
            this.lastGapLogKey = null;
            if (endedAdBreakKey && this.processedAdBreakIds.has(endedAdBreakKey) && !this.blockedAdBreakIds.has(endedAdBreakKey) && !this.failedAdBreakIds.has(endedAdBreakKey)) {
              this.#markAdBreakUnconfirmed(endedAdBreakKey, "break-ended-without-playback-confirmation", {
                channel,
                contextId: playbackContextId || null
              });
            }
            this.logger.debug("Engine", "Ad break ended, live playlist restored", {
              channel,
              contextId: playbackContextId || null,
              transition: "ad-detected -> live",
              mediaState: mediaCtx?.stateMachine?.state || null,
              playerIds: mediaCtx ? [...mediaCtx.playerIds] : [],
              liveResumedAfterMs,
              hadDeliveredCleanHandoff,
              bufferAheadSeconds: this.#getBufferAheadSeconds(playbackContextId),
              decoder: (() => {
                const video = this.#findPrimaryVideo(false, playbackContextId);
                return video ? {
                  paused: Boolean(video.paused),
                  readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                  networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                  currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                  decodedFrames: this.#getDecodedFrameCount(video)
                } : null;
              })()
            });
            Object.assign(statusPatch, {
              isAdActive: false,
              lastChannel: channel ?? this.status.lastChannel,
              activeStage: this.status.proxyStatus === "ok" ? "stage-1-proxy" : "idle",
              activeProfile: null,
              liveContentRestoredCount: this.status.liveContentRestoredCount + 1
            });
            this.#updateStatus(statusPatch);
            this.reconcilePictureByPicturePlayers();
            this.startPostAdRecovery(channel, requestEpoch, playbackContextId);
            if ((playbackContextId ? this.#getQualityRestoreState(playbackContextId)?.isDowngraded : this.status.isDowngradedQuality) && channel && requestEpoch === this.channelEpoch) {
              void this.maybeRestoreOriginalQuality(channel, requestEpoch, cfg, signal, playbackContextId);
            }
            return manifest;
          }
          this.#updateStatus({
            ...statusPatch,
            decodedResolution: playbackContextId ? this.#getDecodedVideoResolutionForContext(playbackContextId) : this.#getDecodedVideoResolution()
          });
          this.reconcilePictureByPicturePlayers();
          if ((playbackContextId ? this.#getQualityRestoreState(playbackContextId)?.isDowngraded : this.status.isDowngradedQuality) && channel && requestEpoch === this.channelEpoch) {
            const contextRestoreState = playbackContextId ? this.#getQualityRestoreState(playbackContextId)?.restoreState : this.status.qualityRestoreState;
            if (contextRestoreState === "handed-off") {
              this.confirmQualityRestoration(playbackContextId);
            } else if (contextRestoreState === "candidate-ready") {
              const handedOffMedia = await this.#tryActiveQualityHandoffMedia(
                channel,
                requestEpoch,
                url,
                parsedPrimary,
                manifest,
                cfg,
                signal,
                playbackContextId
              );
              if (handedOffMedia) {
                return handedOffMedia;
              }
            } else {
              void this.maybeRestoreOriginalQuality(channel, requestEpoch, cfg, signal, playbackContextId);
            }
          }
          return manifest;
        }
        const nowMs = Date.now();
        const adStartLiveGen = this.cleanLiveGeneration;
        const isNewAdBreak = !this.status.isAdActive || this.activeAdContext?.channel !== channel || this.activeAdContext?.epoch !== requestEpoch;
        if (this.status.isAdActive === false && this.postAdRecoveryTimer !== null) {
          this.#stopPostAdRecovery("cancelled");
        }
        this.lastAdSignalAt = nowMs;
        this.activeAdPlaylistUrl = url;
        if (!this.activeAdContext || this.activeAdContext.epoch !== requestEpoch || this.activeAdContext.channel !== channel) {
          this.activeAdContext = {
            channel,
            epoch: requestEpoch,
            playlistKey,
            rendition: renditionInfo?.rendition ?? null,
            lastMediaSequence: parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : null,
            adRangeIds: /* @__PURE__ */ new Set(),
            cleanConfirmationsByKey: /* @__PURE__ */ new Map()
          };
        } else {
          this.activeAdContext.playlistKey = playlistKey;
          if (renditionInfo?.rendition) {
            this.activeAdContext.rendition = renditionInfo.rendition;
          }
          if (parsedPrimary.hasExplicitMediaSequence) {
            this.activeAdContext.lastMediaSequence = parsedPrimary.mediaSequence;
          }
          this.activeAdContext.cleanConfirmationsByKey.clear();
        }
        if (Array.isArray(parsedPrimary.adRangeIds)) {
          for (const id of parsedPrimary.adRangeIds) {
            this.activeAdRangeIds.add(id);
            this.activeAdContext.adRangeIds.add(id);
          }
        }
        if (this.adBreakStartedAt === 0) {
          this.adBreakStartedAt = nowMs;
          this.firstLiveDuringAdAt = 0;
          this.logger.debug("Engine", "Ad break telemetry started", {
            channel,
            bufferAheadOnAdStart: this.#getBufferAheadSeconds(mediaCtx?.id || null)
          });
        }
        this.#refreshHoldTimer();
        const isNewlyContaminatedAcquisition = this.establishedMasterAcquisitionId !== null && this.contaminatedAcquisitionId !== this.establishedMasterAcquisitionId;
        if (isNewlyContaminatedAcquisition) {
          this.contaminatedAcquisitionId = this.establishedMasterAcquisitionId;
          this.pendingVerifiedCleanMaster = null;
          const activeProf = this.status.lastCleanMasterProfileId;
          if (activeProf && activeProf !== "proxy") {
            this.contaminatedProfileCooldowns.set(activeProf, nowMs + CLEAN_MASTER_PROFILE_COOLDOWN_MS);
          }
        }
        this.#updateStatus({
          adMarkersDetectedCount: this.status.adMarkersDetectedCount + 1,
          cleanMasterContaminatedCount: this.status.cleanMasterContaminatedCount + (isNewlyContaminatedAcquisition ? 1 : 0)
        });
        this.logger.info("Engine", "Ad markers detected in media playlist", {
          url,
          channel,
          contextId: mediaCtx?.id || null,
          transition: `${mediaCtx?.stateMachine?.state || "unknown"} -> ad-detected`,
          playerIds: mediaCtx ? [...mediaCtx.playerIds] : [],
          contextAdActive: mediaCtx?.adState?.isAdActive ?? null,
          bufferAheadSeconds: this.#getBufferAheadSeconds(mediaCtx?.id || null)
        });
        if (cfg.debugLogging) {
          this.logger.debug("Engine", "Matched ad markers", {
            channel,
            ...inspectMediaAds(manifest, parsedPrimary)
          });
        }
        const useMuteKeep = cfg.noBackupMode === "stream-continuity" || cfg.noBackupMode === "mute-keep";
        const effectiveStrict = useMuteKeep ? false : cfg.strictMode;
        let rewritten = rewriteMediaPlaylist(manifest, {
          strictMode: effectiveStrict,
          primaryBaseUrl: url,
          parsedPrimary
        });
        if (rewritten.usedSafeFallback && hasActualAds && !useMuteKeep) {
          const gapFallback = markAdSegmentsAsGaps(manifest, { parsedPrimary, primaryBaseUrl: url });
          if (gapFallback.ok) {
            rewritten = {
              ...rewritten,
              manifest: gapFallback.manifest,
              adBlockingGap: true,
              stats: {
                ...rewritten.stats,
                gapMarkedCount: gapFallback.gapMarkedCount,
                gapMarkedPartCount: gapFallback.gapMarkedPartCount,
                strippedCount: gapFallback.gapMarkedCount,
                remainingSegments: parsedPrimary.segments.length
              }
            };
          }
        }
        const handoffContextId = mediaCtx?.id || null;
        const shouldPreWarmCleanMedia = rewritten.usedSafeFallback || (rewritten.stats?.strippedCount || 0) >= 2 || Boolean(!cfg.useProxy && mediaCtx && (rewritten.stats?.adSegmentsBefore || 0) >= 1 && (rewritten.stats?.liveSegmentsBefore || 0) >= 1);
        let cleanMediaPreparationPromise = null;
        if (hasActualAds && shouldPreWarmCleanMedia && !useMuteKeep && channel && requestEpoch === this.channelEpoch && !signal?.aborted && !this.#getVerifiedHandoff(handoffContextId)) {
          const preparation = this.#prepareCleanMediaForAd(channel, requestEpoch, url, parsedPrimary, manifest, cfg, handoffContextId);
          cleanMediaPreparationPromise = handoffContextId && !this.cleanMediaPreparationsByContext.has(handoffContextId) ? null : preparation;
        }
        if ((rewritten.usedSafeFallback || hasActualAds && (Boolean(this.#getVerifiedHandoff(handoffContextId)) || Boolean(cleanMediaPreparationPromise))) && !useMuteKeep && channel && requestEpoch === this.channelEpoch && !signal?.aborted) {
          const startCleanLiveGeneration = this.cleanLiveGeneration;
          const startContextPlaybackGen = handoffContextId ? this.mediaContexts.getContext(handoffContextId)?.playbackGeneration ?? 0 : 0;
          const cleanHandoffWaitStartedAt = Date.now();
          const handoffAtRequestStart = this.#getVerifiedHandoff(handoffContextId);
          const hasVerifiedHandoff = Boolean(handoffAtRequestStart && handoffAtRequestStart.channel === channel && handoffAtRequestStart.epoch === requestEpoch && handoffAtRequestStart.primaryPlaylistKey === normalizePlaylistIdentity(url));
          const preparationPromise = hasVerifiedHandoff ? this.#tryAcquireCleanMidRollMedia(channel, requestEpoch, url, parsedPrimary, manifest, cfg, signal, handoffContextId) : cleanMediaPreparationPromise || this.#prepareCleanMediaForAd(channel, requestEpoch, url, parsedPrimary, manifest, cfg, handoffContextId);
          let abortPreparationWait;
          let cleanPreparationTimer = null;
          let bufferAheadAtHandoff = this.#getBufferAheadSeconds(handoffContextId);
          if (bufferAheadAtHandoff === null && handoffContextId && this.#findPrimaryVideo(false, handoffContextId) === null && (this.playerRegistry.getDiagnostics?.()?.activePlayers ?? 0) === 1) {
            bufferAheadAtHandoff = this.#getBufferAheadSeconds(null);
          }
          const nowWait = Date.now();
          const waitCtxLastReacquire = handoffContextId ? this.lastCleanMasterReacquireAtByContext.get(handoffContextId) ?? 0 : this.lastCleanMasterReacquireAt;
          const waitInflightKey = handoffContextId ? `${channel}:${requestEpoch}:${handoffContextId}` : `${channel}:${requestEpoch}`;
          const reacquireWaitBlocked = !hasVerifiedHandoff && !this.acquisitionManager.getInFlightEntry(waitInflightKey) && this.status.isAdActive && waitCtxLastReacquire > 0 && CLEAN_MASTER_REACQUIRE_COOLDOWN_MS - (nowWait - waitCtxLastReacquire) > 600 && !CLEAN_MASTER_PROFILES.some((p) => {
            const cExp = this.contaminatedProfileCooldowns.get(p.id) ?? 0;
            const iEntry = this.incompatibleRenditionProfiles.get(p.id);
            const iExp = typeof iEntry === "number" ? iEntry : iEntry?.expiresAt ?? 0;
            return cExp <= nowWait && iExp <= nowWait;
          });
          const cleanWaitBudgetMs = reacquireWaitBlocked ? 0 : bufferAheadAtHandoff === null ? 250 : bufferAheadAtHandoff <= 0.1 ? 600 : bufferAheadAtHandoff < 0.4 ? 350 : Math.max(250, Math.min(750, Math.floor(bufferAheadAtHandoff * 1e3) - 150));
          const budgetedPreparation = Promise.race([
            preparationPromise,
            new Promise((resolve) => {
              cleanPreparationTimer = setTimeout(() => resolve({ timedOut: true }), cleanWaitBudgetMs);
            })
          ]);
          const midRollResult = signal ? await Promise.race([
            budgetedPreparation,
            new Promise((resolve) => {
              abortPreparationWait = () => resolve({ stale: true });
              if (signal.aborted) abortPreparationWait();
              else signal.addEventListener("abort", abortPreparationWait, { once: true });
            })
          ]) : await budgetedPreparation;
          if (cleanPreparationTimer !== null) clearTimeout(cleanPreparationTimer);
          if (abortPreparationWait) signal.removeEventListener("abort", abortPreparationWait);
          if (midRollResult?.timedOut) {
            this.logger.warn("Stage2N", "Clean candidate exceeded the measured playback buffer budget; preserving playback while acquisition continues", {
              channel,
              contextId: handoffContextId,
              bufferAheadSeconds: bufferAheadAtHandoff,
              waitBudgetMs: cleanWaitBudgetMs
            });
          }
          const currentCtxAfterAwait = handoffContextId ? this.mediaContexts.getContext(handoffContextId) : null;
          const generationStillValid = handoffContextId ? Boolean(currentCtxAfterAwait && !currentCtxAfterAwait.invalidated && currentCtxAfterAwait.playbackGeneration === startContextPlaybackGen) : this.cleanLiveGeneration === startCleanLiveGeneration;
          if (!generationStillValid || requestEpoch !== this.channelEpoch || signal?.aborted) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            return manifest;
          }
          const currentHandoff = this.#getVerifiedHandoff(handoffContextId);
          const resultOwnsCurrentHandoff = Boolean(
            midRollResult?.acquisitionId && currentHandoff && (currentHandoff.acquisitionId === midRollResult.acquisitionId || currentHandoff.verifiedAcquisitionId === midRollResult.acquisitionId)
          );
          if (midRollResult?.stale || handoffAtRequestStart && currentHandoff && currentHandoff !== handoffAtRequestStart && !midRollResult?.reused && !resultOwnsCurrentHandoff) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            return manifest;
          }
          if (midRollResult?.mediaText) {
            const candidateValidation = validateMediaPlaylist(midRollResult.mediaText);
            const candidateParsed = parseMediaPlaylist(midRollResult.mediaText);
            if (!candidateValidation.valid || !candidateParsed.segments.length || candidateParsed.adSegments > 0 || hasAdMarkers(midRollResult.mediaText) || !midRollResult.independentInitialTimeline && !areMediaPlaylistsCompatible(
              parsedPrimary,
              candidateParsed,
              midRollResult.cleanMediaUrl,
              manifest,
              midRollResult.mediaText,
              { isPreRoll: midRollResult.isPreRoll, primaryBaseUrl: url }
            )) {
              if (midRollResult.reused && this.#getVerifiedHandoff(handoffContextId)?.cleanMediaUrl === midRollResult.cleanMediaUrl) {
                this.#clearVerifiedHandoff(handoffContextId);
              }
              const rejectedPreparation = handoffContextId ? this.cleanMediaPreparationsByContext.get(handoffContextId) : this._legacyCleanMediaPreparationInFlight;
              if (rejectedPreparation?.completedAt != null && rejectedPreparation.promise === preparationPromise) {
                if (handoffContextId && this.cleanMediaPreparationsByContext.get(handoffContextId) === rejectedPreparation) {
                  this.cleanMediaPreparationsByContext.delete(handoffContextId);
                } else if (!handoffContextId && this._legacyCleanMediaPreparationInFlight === rejectedPreparation) {
                  this._legacyCleanMediaPreparationInFlight = null;
                }
              }
              return rewritten.manifest;
            }
            let handoffVideo = this.#findPrimaryVideo(false, handoffContextId);
            if (!handoffVideo && handoffContextId) {
              this.playerRegistry.scan();
              if ((this.playerRegistry.getDiagnostics?.()?.activePlayers ?? 0) === 1) {
                handoffVideo = this.#findPrimaryVideo(false, null);
              }
            }
            const progressCheck = this.#recordAndCheckCleanHandoffProgress(handoffContextId, {
              channel,
              epoch: requestEpoch,
              profileId: midRollResult.profileId,
              cleanMediaUrl: midRollResult.cleanMediaUrl,
              video: handoffVideo
            });
            if (progressCheck.stalled) {
              const stalledProfileId = midRollResult.profileId || null;
              this.#clearVerifiedHandoff(handoffContextId);
              this.handoffProgressByContext.delete(handoffContextId || "__legacy__");
              if (handoffContextId) this.cleanMediaPreparationsByContext.delete(handoffContextId);
              else this._legacyCleanMediaPreparationInFlight = null;
              if (stalledProfileId && stalledProfileId !== "proxy") {
                const stallNow = Date.now();
                this.contaminatedProfileCooldowns.set(stalledProfileId, stallNow + CLEAN_MASTER_PROFILE_COOLDOWN_MS);
                this.#clearVerifiedPtsCacheForProfile(channel, requestEpoch, stalledProfileId);
                if (CLEAN_MASTER_PROFILES.some((p) => (this.contaminatedProfileCooldowns.get(p.id) ?? 0) <= stallNow)) {
                  if (handoffContextId) this.lastCleanMasterReacquireAtByContext.set(handoffContextId, 0);
                  else this.lastCleanMasterReacquireAt = 0;
                }
              }
              const stallWdKey = this.#getWatchdogContextKey(handoffContextId);
              if (stallWdKey) {
                this.recoveryManager.recordWatchdogSignal({
                  contextId: stallWdKey,
                  channelEpoch: requestEpoch,
                  trigger: "decoder-stall",
                  action: "clean-handoff-no-decoder-progress"
                });
                this.#syncWatchdogStatus();
              }
              this.logger.warn("Stage2N", "Clean media handoff invalidated after repeated deliveries without decoder progress", {
                channel,
                contextId: handoffContextId,
                profileId: stalledProfileId,
                deliveries: progressCheck.deliveries,
                noProgressDeliveries: progressCheck.noProgressDeliveries,
                elapsedMs: progressCheck.elapsedMs,
                currentTime: progressCheck.currentTime,
                decodedFrames: progressCheck.decodedFrames
              });
              return rewritten.manifest;
            }
            if (midRollResult.reused) {
              const currentHandoff2 = this.#getVerifiedHandoff(handoffContextId);
              if (!currentHandoff2 || currentHandoff2.channel !== channel || currentHandoff2.epoch !== requestEpoch || currentHandoff2.primaryPlaylistKey !== normalizePlaylistIdentity(url) || currentHandoff2.configKey !== configKey || currentHandoff2.expiresAt <= Date.now() || currentHandoff2.acquisitionId != null && currentHandoff2.acquisitionId !== this.establishedMasterAcquisitionId) {
                return rewritten.manifest;
              }
              if (currentHandoff2.acquisitionId == null && midRollResult.acquisitionId) {
                currentHandoff2.acquisitionId = midRollResult.acquisitionId;
                currentHandoff2.verifiedAcquisitionId = null;
              }
              currentHandoff2.deliveryConfirmed = true;
              currentHandoff2.deliveredAt = Date.now();
              currentHandoff2.independentInitialTimeline = false;
            } else {
              this.#setVerifiedHandoff({
                channel,
                epoch: requestEpoch,
                contextId: handoffContextId,
                primaryPlaylistKey: normalizePlaylistIdentity(url),
                cleanMediaUrl: midRollResult.cleanMediaUrl,
                cleanMaster: midRollResult.cleanMaster,
                masterUrl: midRollResult.masterUrl,
                profileId: midRollResult.profileId,
                acquisitionId: midRollResult.acquisitionId,
                expiresAt: Date.now() + 12e3,
                lastVerifiedMediaText: midRollResult.mediaText,
                lastVerifiedMediaAt: Date.now(),
                lastPrimarySequence: parsedPrimary.mediaSequence,
                lastCleanSequence: midRollResult.lastCleanSequence,
                sameSequenceRefreshes: 0,
                lastSequenceAdvanceAt: Date.now(),
                isPreRoll: midRollResult.isPreRoll,
                independentInitialTimeline: false,
                adaptiveSwap: Boolean(midRollResult.adaptiveSwap),
                adaptiveSwapDelivered: Boolean(midRollResult.adaptiveSwap),
                adaptiveDetail: midRollResult.adaptiveDetail || null,
                qualityDowngrade: Boolean(midRollResult.qualityDowngrade),
                configKey,
                lastElapsedStatus: checkTwitchElapsedSecsCompatibility(manifest, midRollResult.mediaText).status === "compatible" ? "verified" : null,
                timelineVerificationStatus: midRollResult.timelineVerificationStatus || "unknown",
                timelineVerificationReason: midRollResult.timelineVerificationReason || null,
                deliveryConfirmed: true,
                deliveredAt: Date.now()
              }, handoffContextId);
            }
            this.pendingVerifiedCleanMaster = null;
            this.#indexMasterRenditions(midRollResult.masterUrl, midRollResult.cleanMaster);
            if (midRollResult.acquisitionId) {
              this.channelMasterAcquired = true;
              this.establishedMasterAcquisitionId = midRollResult.acquisitionId;
              this.contaminatedAcquisitionId = null;
            }
            const newlyDowngradedByCleanHandoff = Boolean(midRollResult.qualityDowngrade && !this.status.isDowngradedQuality);
            if (newlyDowngradedByCleanHandoff) {
              this.downgradedQualitySince = Date.now();
              this.qualityRestoreAttemptsCount = 0;
              this.downgradePreferredQuality = String(cfg.preferredQuality || "chunked").toLowerCase();
              this.qualityRestoreHandoff = null;
            }
            if (handoffContextId) {
              this.mediaContexts.transitionState(handoffContextId, "clean-handoff", "verified-clean-media-delivered");
              this.mediaContexts.updateAdState(handoffContextId, {
                isAdActive: false,
                primaryAdActive: true,
                activeStage: "stage-2-clean-master"
              });
              const deliveredContext = this.mediaContexts.getContext(handoffContextId);
              if (deliveredContext) deliveredContext.liveTimelineEstablished = true;
            }
            const recoveredFromGap = this.status.activeStage === "ad-blocking-gap";
            this.#updateStatus({
              activeStage: "stage-2-clean-master",
              activeProfile: midRollResult.profileId ?? this.status.activeProfile,
              lastCleanMasterProfileId: midRollResult.profileId ?? this.status.lastCleanMasterProfileId,
              lastChannel: channel ?? this.status.lastChannel,
              isAdActive: true,
              hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
              playlistsModifiedCount: this.status.playlistsModifiedCount + 1,
              midRollCleanMediaDeliveredCount: this.status.midRollCleanMediaDeliveredCount + 1,
              ...recoveredFromGap ? { lastFallbackRecoveryOutcome: "clean-source-recovered" } : {},
              ...midRollResult.isPreRoll ? { cleanMasterPreRollSwapsCount: this.status.cleanMasterPreRollSwapsCount + 1 } : {},
              ...midRollResult.adaptiveSwap ? { cleanMasterAdaptiveSwapsCount: this.status.cleanMasterAdaptiveSwapsCount + 1 } : {},
              ...newlyDowngradedByCleanHandoff ? { isDowngradedQuality: true, qualityRestoreState: "waiting" } : {},
              hasPlayableSegments: true,
              lastPlaylistError: false,
              handoffPhase: "playlist-delivered",
              playbackOutcome: "clean-playlist-only"
            });
            if (parsedPrimary.adSegments > 0 && !this.#isContextBoundOnlyToSidePlayer(handoffContextId)) {
              const stage2BreakKey = this.#getCurrentAdBreakKey(channel, requestEpoch, parsedPrimary);
              const isUniqueStage2Detected = this.#markAdBreakDetected(stage2BreakKey);
              if (isUniqueStage2Detected) {
                this.#updateStatus({ adBreaksDetectedCount: this.status.adBreaksDetectedCount + 1, adSuppressionOutcome: "none" });
                this.#recordStatEvent("d", stage2BreakKey, 1);
              }
              this.lastProcessedAdBreakKey = stage2BreakKey;
              if (handoffContextId) this.#setBoundedMapEntry(this.lastProcessedAdBreakKeyByContext, handoffContextId, stage2BreakKey, 64);
              this.#recordBlockedAdBreak(stage2BreakKey, "stage-2-clean-handoff", {
                channel,
                contextId: handoffContextId,
                replacedAdSegments: parsedPrimary.adSegments,
                cleanProfileId: midRollResult.profileId || null
              });
              this.#maybeConfirmActiveCleanHandoffSuppression(stage2BreakKey, handoffContextId);
            }
            this.reconcilePictureByPicturePlayers();
            this.logger.info("Stage2N", "Clean media handoff delivered for active ad playlist", {
              channel,
              contextId: handoffContextId,
              transition: "ad-detected -> clean-handoff",
              mediaState: handoffContextId ? this.mediaContexts.getContext(handoffContextId)?.stateMachine?.state || null : null,
              playerIds: handoffContextId ? [...this.mediaContexts.getContext(handoffContextId)?.playerIds || []] : [],
              cacheReuse: Boolean(midRollResult.cacheReuse),
              timelineVerificationStatus: midRollResult.timelineVerificationStatus || null,
              timelineVerificationReason: midRollResult.timelineVerificationReason || null,
              handoffWaitMs: Math.max(0, Date.now() - cleanHandoffWaitStartedAt),
              primarySequence: parsedPrimary.mediaSequence ?? null,
              cleanSequence: candidateParsed.mediaSequence ?? null,
              liveSegments: candidateParsed.segments.length,
              bufferAheadSeconds: this.#getBufferAheadSeconds(handoffContextId),
              decoder: (() => {
                const video = this.#findPrimaryVideo(false, handoffContextId);
                return video ? {
                  paused: Boolean(video.paused),
                  readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                  networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                  currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                  decodedFrames: this.#getDecodedFrameCount(video)
                } : null;
              })()
            });
            this.lastUnchangedManifest = {
              url,
              manifest,
              channel,
              epoch: requestEpoch,
              configKey,
              isAdActive: true,
              liveGen: adStartLiveGen,
              result: midRollResult.mediaText,
              at: Date.now()
            };
            return midRollResult.mediaText;
          }
        }
        const playlistWasModified = rewritten.manifest !== manifest;
        if (rewritten.stats.liveSegmentsBefore > 0 && this.firstLiveDuringAdAt === 0 && this.adBreakStartedAt > 0) {
          this.firstLiveDuringAdAt = Date.now();
          this.logger.debug("Engine", "First live segments appeared during ad break", {
            channel,
            firstLiveAfterMs: this.firstLiveDuringAdAt - this.adBreakStartedAt,
            liveSegmentsBefore: rewritten.stats.liveSegmentsBefore,
            bufferAheadSeconds: this.#getBufferAheadSeconds(mediaCtx?.id || null)
          });
        }
        const stage = rewritten.adBlockingGap ? "ad-blocking-gap" : rewritten.usedSafeFallback ? "safe-fallback" : useMuteKeep ? "passthrough" : cfg.strictMode ? "stage-3-strict" : "passthrough";
        const adClassified = rewritten.stats.adSegmentsBefore ?? 0;
        const adModified = rewritten.adBlockingGap ? rewritten.stats.gapMarkedCount ?? 0 : rewritten.usedSafeFallback ? 0 : rewritten.stats.strippedCount ?? 0;
        const remainingSegments = rewritten.stats.remainingSegments ?? 0;
        const playableSegments = Math.max(0, remainingSegments - (rewritten.stats.gapMarkedCount ?? 0));
        const isEmptyPlaylist = remainingSegments === 0;
        const stageChanged = this.status.activeStage !== stage;
        if (mediaCtx) {
          this.mediaContexts.updateAdState(mediaCtx.id, {
            primaryAdActive: true,
            activeStage: stage
          });
        }
        const isSideOnlyContext = this.#isContextBoundOnlyToSidePlayer(mediaCtx?.id || null);
        const currentAdBreakKey = this.#getCurrentAdBreakKey(channel, requestEpoch, parsedPrimary);
        const isUniqueDetectedBreak = !isSideOnlyContext && this.#markAdBreakDetected(currentAdBreakKey);
        if (isUniqueDetectedBreak && this.status.adSuppressionOutcome !== "pending") {
          this.status = { ...this.status, adSuppressionOutcome: "none" };
        }
        if (!isSideOnlyContext) {
          if (rewritten.usedSafeFallback && !rewritten.adBlockingGap) {
            this.#markAdBreakFailed(currentAdBreakKey, rewritten.fallbackReason || "safe-fallback-original-playlist", {
              channel,
              contextId: mediaCtx?.id || null
            });
          } else if (rewritten.adBlockingGap && (rewritten.stats?.gapMarkedCount || 0) > 0) {
            this.lastProcessedAdBreakKey = currentAdBreakKey;
            if (mediaCtx?.id) this.#setBoundedMapEntry(this.lastProcessedAdBreakKeyByContext, mediaCtx.id, currentAdBreakKey, 64);
            this.#recordBlockedAdBreak(currentAdBreakKey, "ad-blocking-gap", {
              channel,
              contextId: mediaCtx?.id || null,
              gapMarkedCount: rewritten.stats.gapMarkedCount
            });
          } else if (!rewritten.usedSafeFallback && stage === "stage-3-strict" && (rewritten.stats?.strippedCount || 0) > 0) {
            this.lastProcessedAdBreakKey = currentAdBreakKey;
            if (mediaCtx?.id) this.#setBoundedMapEntry(this.lastProcessedAdBreakKeyByContext, mediaCtx.id, currentAdBreakKey, 64);
            this.#recordBlockedAdBreak(currentAdBreakKey, "stage-3-strict", {
              channel,
              contextId: mediaCtx?.id || null,
              strippedCount: rewritten.stats.strippedCount
            });
          }
        }
        const nextDetectedCount = this.status.adBreaksDetectedCount + (isUniqueDetectedBreak ? 1 : 0);
        if (isUniqueDetectedBreak) this.#recordStatEvent("d", currentAdBreakKey, 1);
        const bufferAheadAtFallback = this.#getBufferAheadSeconds(mediaCtx?.id || null);
        const isGapStarving = Boolean(
          rewritten.adBlockingGap && bufferAheadAtFallback !== null && bufferAheadAtFallback < 0.4
        );
        if (isGapStarving) {
          const gapNow = Date.now();
          let activeProfilesOnCooldown = 0;
          for (const [, expiresAt] of this.contaminatedProfileCooldowns.entries()) {
            if (expiresAt > gapNow) activeProfilesOnCooldown += 1;
          }
          const availableProfilesRemaining = CLEAN_MASTER_PROFILES.filter(
            (p) => (this.contaminatedProfileCooldowns.get(p.id) ?? 0) <= gapNow
          ).length;
          this.logger.warn("Engine", "Ad-blocking gap active with starving buffer and no compatible clean source available", {
            channel,
            contextId: mediaCtx?.id || null,
            bufferAheadSeconds: bufferAheadAtFallback,
            gapMarkedCount: rewritten.stats.gapMarkedCount ?? 0,
            profilesOnCooldown: activeProfilesOnCooldown,
            availableProfilesRemaining,
            lastCleanMediaReason: this.status.lastMidRollCleanMediaReason || null
          });
        }
        this.#updateStatus({
          activeStage: stage,
          lastChannel: channel ?? this.status.lastChannel,
          isAdActive: true,
          activeProfile: null,
          adBreaksDetectedCount: nextDetectedCount,
          hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
          playlistsModifiedCount: this.status.playlistsModifiedCount + (playlistWasModified ? 1 : 0),
          adSegmentsClassifiedCount: this.status.adSegmentsClassifiedCount + adClassified,
          adSegmentsModifiedCount: this.status.adSegmentsModifiedCount + adModified,
          emptyPlaylistCount: this.status.emptyPlaylistCount + (isEmptyPlaylist ? 1 : 0),
          hasPlayableSegments: playableSegments > 0,
          lastPlaylistError: false,
          ...isGapStarving ? { lastFallbackRecoveryOutcome: "gap-starving-no-clean-source" } : {},
          playbackOutcome: rewritten.adBlockingGap ? "ad-blocking-gap" : rewritten.usedSafeFallback ? "fallback-original" : isEmptyPlaylist ? "unknown" : "clean-playlist-only",
          safeFallbacksTriggered: this.status.safeFallbacksTriggered + (rewritten.usedSafeFallback ? 1 : 0)
        });
        this.lastUnchangedManifest = {
          url,
          manifest,
          channel,
          epoch: requestEpoch,
          configKey,
          isAdActive: !rewritten.usedSafeFallback || this.status.isAdActive,
          liveGen: adStartLiveGen,
          result: rewritten.manifest,
          at: Date.now()
        };
        if (rewritten.adBlockingGap) {
          const gapLogKey = `${channel || "unknown"}|${mediaCtx?.id || "global"}|${rewritten.fallbackReason || "gap"}|${rewritten.stats?.gapMarkedCount || 0}|${rewritten.stats?.gapMarkedPartCount || 0}`;
          if (gapLogKey !== this.lastGapLogKey) {
            this.lastGapLogKey = gapLogKey;
            this.logger.warn("Engine", "Known ad segments marked as HLS gaps because no compatible clean media was available", {
              channel,
              contextId: mediaCtx?.id || null,
              transition: `${mediaCtx?.stateMachine?.state || "ad-detected"} -> safe-fallback`,
              reason: rewritten.fallbackReason,
              primaryMediaSequence: parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : null,
              primaryDiscontinuitySequence: parsedPrimary.hasExplicitDiscontinuitySequence ? parsedPrimary.discontinuitySequence : null,
              gapMarkedCount: rewritten.stats?.gapMarkedCount || 0,
              gapMarkedPartCount: rewritten.stats?.gapMarkedPartCount || 0,
              totalSegments: parsedPrimary.segments.length,
              playerIds: mediaCtx ? [...mediaCtx.playerIds] : [],
              bufferAheadSeconds: this.#getBufferAheadSeconds(mediaCtx?.id || null),
              decoder: (() => {
                const video = this.#findPrimaryVideo(false, mediaCtx?.id || null);
                return video ? {
                  paused: Boolean(video.paused),
                  readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                  networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                  currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                  decodedFrames: this.#getDecodedFrameCount(video)
                } : null;
              })()
            });
            this.logger.info("Engine", "Ad-blocking-first fallback is active; current ad slots remain sequence-aligned and are marked as gaps", {
              channel,
              contextId: mediaCtx?.id || null,
              gapMarkedCount: rewritten.stats?.gapMarkedCount || 0,
              gapMarkedPartCount: rewritten.stats?.gapMarkedPartCount || 0,
              fallbackReason: rewritten.fallbackReason,
              playbackOutcome: "controlled-interruption-until-clean-media-returns"
            });
          }
        } else if (rewritten.usedSafeFallback) {
          if (hasActualAds && !useMuteKeep) {
            this.logger.warn("Engine", "Ad-blocking gap fallback rejected; original playlist remains available because structural safety could not be proven", {
              channel,
              contextId: mediaCtx?.id || null,
              fallbackReason: rewritten.fallbackReason
            });
          }
          const fbKey = `${channel || "unknown"}:${rewritten.fallbackReason || "unknown"}`;
          const fbNow = Date.now();
          const isRepeatFb = this.lastSafeFallbackWarn.key === fbKey && fbNow - this.lastSafeFallbackWarn.at < SAFE_WARN_COOLDOWN_MS;
          if (!isRepeatFb) {
            this.lastSafeFallbackWarn = { key: fbKey, at: fbNow };
            this.logger.warn(
              "Engine",
              "Safe fallback activated to prevent empty or invalid playlist",
              {
                channel,
                reason: rewritten.fallbackReason,
                totalSegments: rewritten.stats.totalSegments
              }
            );
          } else {
            this.logger.debug(
              "Engine",
              "Safe fallback remains active (original playlist preserved)",
              {
                channel,
                reason: rewritten.fallbackReason,
                totalSegments: rewritten.stats.totalSegments
              }
            );
          }
        } else if (isEmptyPlaylist) {
          this.logger.warn(
            "Engine",
            "Empty media playlist after strict ad strip (0 playable segments)",
            {
              channel,
              totalSegments: rewritten.stats.totalSegments,
              strippedCount: rewritten.stats.strippedCount
            }
          );
        }
        const withinSwitchWindow = !this.channelEntryRecovered && this.channelSwitchedAt > 0 && Date.now() - this.channelSwitchedAt <= 4e3;
        if (stage === "stage-3-strict" && rewritten.stats.strippedCount > 0 && (isNewAdBreak || withinSwitchWindow)) {
          this.channelEntryRecovered = true;
          this.#triggerStrictEntryRecovery();
        }
        if (rewritten.usedSafeFallback && !rewritten.adBlockingGap) {
          this.logger.debug(
            "Engine",
            "Safe fallback active (original playlist preserved)",
            rewritten.stats
          );
        } else if (isNewAdBreak || stageChanged) {
          this.logger.info("Engine", `Ad break active (${stage})`, rewritten.stats);
        } else {
          this.logger.debug("Engine", `Rewrote playlist (${stage})`, rewritten.stats);
        }
        return rewritten.manifest;
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        this.#updateStatus({
          hlsProcessingErrors: this.status.hlsProcessingErrors + 1,
          lastPlaylistError: true
        });
        this.logger.warn(
          "Engine",
          "Media playlist processing failed; passing through original playlist",
          {
            channel: this.currentChannel,
            error: err?.message ?? String(err)
          }
        );
        return manifest;
      }
    }
    async #fetchWithTimeout(url, init = {}, timeoutMs = PROXY_TIMEOUT_MS, { retryOnTransient = false, deadline = null } = {}) {
      const maxAttempts = retryOnTransient ? 2 : 1;
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const externalSignal = init?.signal ?? this.channelAbortController?.signal;
        if (externalSignal?.aborted) {
          this.#bumpNetworkStats({ internalRequestsAborted: 1 });
          const abortErr = new Error("Request aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        const effectiveTimeoutMs = deadline ? Math.min(timeoutMs, deadline - Date.now()) : timeoutMs;
        if (effectiveTimeoutMs <= 25) {
          const abortErr = new Error("Request budget exhausted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        const controller = new AbortController();
        let timedOut = false;
        let onExternalAbort = null;
        let signal = controller.signal;
        if (externalSignal) {
          if (typeof AbortSignal.any === "function") {
            signal = AbortSignal.any([externalSignal, controller.signal]);
          } else {
            onExternalAbort = () => controller.abort(externalSignal.reason);
            externalSignal.addEventListener("abort", onExternalAbort, { once: true });
          }
        }
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, effectiveTimeoutMs);
        this.#bumpNetworkStats({
          internalNetworkRequests: 1,
          internalRequestsActive: 1,
          ...attempt > 1 ? { retryAttempts: 1 } : {}
        });
        let keepControllerForBody = false;
        try {
          const res = await this.nativeFetch(url, {
            ...init,
            signal
          });
          if (retryOnTransient && attempt < maxAttempts && res.status >= 500) {
            this.#bumpNetworkStats({ internalRequestsFailed: 1 });
            if (deadline && deadline - Date.now() <= 65) {
              return res;
            }
            await new Promise((r) => setTimeout(r, 40));
            continue;
          }
          this.#bumpNetworkStats({ internalRequestsSucceeded: 1 });
          return res;
        } catch (err) {
          lastError = err;
          const isAbort = err?.name === "AbortError" || externalSignal?.aborted;
          if (timedOut && !externalSignal?.aborted) {
            this.#bumpNetworkStats({ internalRequestsTimedOut: 1 });
          } else if (isAbort) {
            this.#bumpNetworkStats({ internalRequestsAborted: 1 });
          } else {
            this.#bumpNetworkStats({ internalRequestsFailed: 1 });
          }
          if (retryOnTransient && attempt < maxAttempts && !isAbort && !timedOut && (!deadline || deadline - Date.now() > 65)) {
            await new Promise((resolve, reject) => {
              if (externalSignal?.aborted) {
                const abortErr = new Error("Request aborted");
                abortErr.name = "AbortError";
                return reject(abortErr);
              }
              const delayTimer = setTimeout(() => {
                externalSignal?.removeEventListener("abort", onDelayAbort);
                resolve();
              }, 40);
              const onDelayAbort = () => {
                clearTimeout(delayTimer);
                const abortErr = new Error("Request aborted");
                abortErr.name = "AbortError";
                reject(abortErr);
              };
              externalSignal?.addEventListener("abort", onDelayAbort, { once: true });
            });
            continue;
          }
          throw err;
        } finally {
          if (!keepControllerForBody) {
            clearTimeout(timer);
            if (externalSignal && onExternalAbort) {
              externalSignal.removeEventListener("abort", onExternalAbort);
            }
          }
          this.#bumpNetworkStats({ internalRequestsActive: -1 });
        }
      }
      throw lastError;
    }
    #requestViaGmOrFetch(url, headers, timeoutMs, signal) {
      if (signal?.aborted) {
        const abortErr = new Error("Request aborted");
        abortErr.name = "AbortError";
        return Promise.reject(abortErr);
      }
      if (typeof GM_xmlhttpRequest === "function") {
        return new Promise((resolve, reject) => {
          let req = null;
          let settled = false;
          const cleanup = () => signal?.removeEventListener?.("abort", onAbort);
          const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback(value);
          };
          const onAbort = () => {
            try {
              req?.abort?.();
            } catch {
            }
            const error = new Error("Request aborted");
            error.name = "AbortError";
            finish(reject, error);
          };
          try {
            req = GM_xmlhttpRequest({
              method: "GET",
              url,
              headers,
              timeout: timeoutMs,
              onload: (response) => {
                if (response.status >= 200 && response.status < 300) {
                  finish(resolve, response.responseText);
                } else {
                  finish(reject, new Error(`HTTP ${response.status}`));
                }
              },
              ontimeout: () => finish(reject, new Error(`Timeout after ${timeoutMs}ms`)),
              onerror: () => finish(reject, new Error("Network error")),
              onabort: () => {
                const error = new Error("Request aborted");
                error.name = "AbortError";
                finish(reject, error);
              }
            });
            if (!settled) {
              if (!settled) {
                if (signal?.aborted) onAbort();
                else signal?.addEventListener?.("abort", onAbort, { once: true });
              }
            }
          } catch (error) {
            finish(reject, error);
          }
        });
      }
      return this.#fetchWithTimeout(
        url,
        {
          method: "GET",
          credentials: "omit",
          headers,
          signal
        },
        timeoutMs
      ).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      });
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.globalState.transition("destroying", "engine-destroy");
      this.channelEpoch += 1;
      this.mediaCapabilityGeneration += 1;
      this.cleanLiveGeneration += 1;
      this.primarySequenceWatermarks.clear();
      this.unsubscribeConfig?.();
      this.unsubscribeConfig = null;
      this.unsubscribeStats?.();
      this.unsubscribeStats = null;
      this.pendingVerifiedCleanMaster = null;
      this.verifiedCleanMediaHandoff = null;
      this.cleanMediaPreparationInFlight = null;
      this.verifiedCleanMediaHandoffsByContext.clear();
      this.disjointResyncAttemptedByKey.clear();
      this.handledDisjointGapSignatures.clear();
      this.ptsProbeCache.clear();
      this.mp4InitInfoCache.clear();
      this.verifiedPtsProfileCache.clear();
      this.lastDeliveredCleanHandoffAtByContext.clear();
      this.handoffProgressByContext.clear();
      this.cleanMediaPreparationsByContext.clear();
      this.lastProcessedAdBreakKeyByContext.clear();
      this.cleanHandoffConfirmBaselineByKey.clear();
      this.lastCleanMasterReacquireAtByContext.clear();
      this.incompatibleRenditionProfiles.clear();
      this.qualityRestoreByContext.clear();
      for (const timer of this.postAdRecoveryTimersByContext.values()) {
        clearInterval(timer);
      }
      this.postAdRecoveryTimersByContext.clear();
      this.postAdRecoveryMetaByContext.clear();
      this.postAdRecoveryGenerationByContext.clear();
      this.mediaCapabilityInFlight.clear();
      this.mediaCapabilityCache.clear();
      this.statusListeners.clear();
      this.acquisitionManager.clear();
      this.playbackManager.clear();
      this.recoveryManager.clear();
      this.recoveryTokens.clear();
      this.recoveryContextKeysByMediaContext.clear();
      this.mediaContexts.clear("runtime-teardown");
      this.mediaUrlContexts.clear();
      this.mediaMasterContexts.clear();
      this.workerRegistry.clear("runtime-teardown");
      this.#restorePbpMutedVideos();
      this.playerRegistry.clear();
      this.#clearHoldTimer();
      this.#syncStallGuard(false);
      this.#stopPostAdRecovery("cancelled");
      this.#clearPostAdStabilityMonitor();
      for (const monitor of [...this.postAdStabilityMonitors.values()]) {
        this.#clearPostAdStabilityMonitor(monitor.contextId);
      }
      this.#detachStallVideoListeners();
      this.#uninstallPauseDiagnostics();
      try {
        this.channelAbortController?.abort();
      } catch {
      }
      this.globalState.transition("destroyed", "engine-destroy-complete");
    }
  };

  // src/core/qualityLock.js
  var QualityLock = class {
    /**
     * @param {object} options
     * @param {{ debug?: Function, warn?: Function }} [options.logger]
     * @param {Document | null} [options.documentRef] Optional document reference for testing
     */
    constructor({ logger, documentRef } = {}) {
      this.logger = logger;
      this.documentRef = documentRef !== void 0 ? documentRef : typeof document !== "undefined" ? document : null;
      this.active = false;
      this.installed = false;
      this.hadOwnHidden = false;
      this.ownHiddenDescriptor = null;
      this.hiddenOverridden = false;
      this.hadOwnVisibility = false;
      this.ownVisibilityDescriptor = null;
      this.visibilityOverridden = false;
      this.visibilityListenerAdded = false;
      this.webkitListenerAdded = false;
      this.visibilityBlocker = (event) => {
        if (!this.active) return;
        event.stopImmediatePropagation();
      };
    }
    #hasPendingCleanup() {
      return this.hiddenOverridden || this.visibilityOverridden || this.visibilityListenerAdded || this.webkitListenerAdded;
    }
    setEnabled(enabled) {
      const next = Boolean(enabled);
      const pendingCleanup = this.#hasPendingCleanup();
      if (next) {
        if (this.active && this.installed) return;
      } else {
        if (!this.active && !this.installed && !pendingCleanup) return;
      }
      const doc = this.documentRef;
      if (!doc) {
        this.active = next;
        return;
      }
      if (next) {
        if (!this.active && pendingCleanup && !this.#restoreVisibility(doc)) {
          this.active = false;
          this.logger?.warn?.(
            "QualityLock",
            "Skipped re-install because previous visibility cleanup is still incomplete"
          );
          return;
        }
        const ok = this.#install(doc);
        this.active = ok;
        if (ok) {
          this.logger?.debug?.("QualityLock", "Background quality forcelock enabled");
        }
      } else {
        this.active = false;
        this.#uninstall(doc);
        this.logger?.debug?.("QualityLock", "Background quality forcelock disabled");
      }
    }
    #install(doc) {
      if (this.installed) return true;
      try {
        this.hadOwnHidden = Object.prototype.hasOwnProperty.call(doc, "hidden");
        this.ownHiddenDescriptor = this.hadOwnHidden ? Object.getOwnPropertyDescriptor(doc, "hidden") ?? null : null;
        this.hadOwnVisibility = Object.prototype.hasOwnProperty.call(doc, "visibilityState");
        this.ownVisibilityDescriptor = this.hadOwnVisibility ? Object.getOwnPropertyDescriptor(doc, "visibilityState") ?? null : null;
        if (this.ownHiddenDescriptor && this.ownHiddenDescriptor.configurable === false) {
          throw new TypeError("document.hidden is non-configurable");
        }
        if (this.ownVisibilityDescriptor && this.ownVisibilityDescriptor.configurable === false) {
          throw new TypeError("document.visibilityState is non-configurable");
        }
        Object.defineProperty(doc, "hidden", {
          configurable: true,
          get: () => false
        });
        this.hiddenOverridden = true;
        Object.defineProperty(doc, "visibilityState", {
          configurable: true,
          get: () => "visible"
        });
        this.visibilityOverridden = true;
        doc.addEventListener("visibilitychange", this.visibilityBlocker, true);
        this.visibilityListenerAdded = true;
        doc.addEventListener("webkitvisibilitychange", this.visibilityBlocker, true);
        this.webkitListenerAdded = true;
        this.installed = true;
        return true;
      } catch (err) {
        this.#restoreVisibility(doc);
        this.logger?.warn?.("QualityLock", `Failed to install visibility override: ${err.message}`);
        return false;
      }
    }
    #restoreVisibility(doc) {
      const errors = [];
      if (this.hiddenOverridden) {
        try {
          if (this.hadOwnHidden && this.ownHiddenDescriptor) {
            Object.defineProperty(doc, "hidden", this.ownHiddenDescriptor);
          } else {
            delete doc.hidden;
          }
          this.hiddenOverridden = false;
          this.hadOwnHidden = false;
          this.ownHiddenDescriptor = null;
        } catch (err) {
          errors.push(`hidden: ${err.message}`);
        }
      }
      if (this.visibilityOverridden) {
        try {
          if (this.hadOwnVisibility && this.ownVisibilityDescriptor) {
            Object.defineProperty(doc, "visibilityState", this.ownVisibilityDescriptor);
          } else {
            delete doc.visibilityState;
          }
          this.visibilityOverridden = false;
          this.hadOwnVisibility = false;
          this.ownVisibilityDescriptor = null;
        } catch (err) {
          errors.push(`visibilityState: ${err.message}`);
        }
      }
      if (this.visibilityListenerAdded) {
        try {
          doc.removeEventListener("visibilitychange", this.visibilityBlocker, true);
          this.visibilityListenerAdded = false;
        } catch (err) {
          errors.push(`visibilitychange: ${err.message}`);
        }
      }
      if (this.webkitListenerAdded) {
        try {
          doc.removeEventListener("webkitvisibilitychange", this.visibilityBlocker, true);
          this.webkitListenerAdded = false;
        } catch (err) {
          errors.push(`webkitvisibilitychange: ${err.message}`);
        }
      }
      this.installed = this.#hasPendingCleanup();
      if (errors.length > 0) {
        this.logger?.warn?.(
          "QualityLock",
          `Partial failure restoring visibility descriptors: ${errors.join("; ")}`
        );
        return false;
      }
      return true;
    }
    #uninstall(doc) {
      if (!this.installed && !this.#hasPendingCleanup()) {
        return;
      }
      this.#restoreVisibility(doc);
    }
    destroy() {
      this.setEnabled(false);
      return !this.installed && !this.#hasPendingCleanup();
    }
  };

  // src/core/firefoxfix.js
  var DEFAULT_FIREFOX_BLOB_REVOKE_DELAY_MS = 1e4;
  var DEFAULT_MAX_WRAP_FAILURES = 2;
  var DEFAULT_WORKER_RUNTIME_RETRY_MS = 3e4;
  var NULL_BODY_STATUSES = /* @__PURE__ */ new Set([204, 205, 304]);
  var WORKER_READY_TYPE = "__TWITCH_ADBLOCK_WORKER_READY__";
  function isFatalMediaWorkerError(event) {
    let name = "";
    let message = "";
    try {
      name = String(event?.error?.name || "");
      message = String(event?.message || event?.error?.message || "");
    } catch {
      return false;
    }
    return name === "RuntimeError" || /(?:^|\b)RuntimeError\b|index out of bounds|memory access out of bounds|finishFrame called without active frame/i.test(message);
  }
  function createWorkerRuntimeCircuit({ now = Date.now, cooldownMs = DEFAULT_WORKER_RUNTIME_RETRY_MS } = {}) {
    const failures = /* @__PURE__ */ new Map();
    const normalizeKey = (raw, scope = "") => {
      let normalized = "";
      try {
        const url = new URL(String(raw));
        normalized = url.protocol === "blob:" ? url.href : `${url.origin}${url.pathname}`;
      } catch {
        normalized = String(raw || "unknown-worker");
      }
      return `${normalized}|page:${String(scope || "/")}`;
    };
    return {
      shouldPassThrough(raw, scope) {
        const key = normalizeKey(raw, scope);
        const state = failures.get(key);
        if (!state) return false;
        if (state.probeActive || now() < state.retryAt) return true;
        state.probeActive = true;
        return false;
      },
      markFatal(raw, scope) {
        const key = normalizeKey(raw, scope);
        if (!failures.has(key) && failures.size >= 24) {
          failures.delete(failures.keys().next().value);
        }
        failures.set(key, {
          retryAt: now() + Math.max(0, Number(cooldownMs) || 0),
          probeActive: false
        });
      },
      markReady(raw, scope) {
        const key = normalizeKey(raw, scope);
        const state = failures.get(key);
        if (state?.probeActive) failures.delete(key);
      },
      markProbeFailed(raw, scope) {
        const key = normalizeKey(raw, scope);
        const state = failures.get(key);
        if (state?.probeActive) {
          state.probeActive = false;
          state.retryAt = now() + Math.max(0, Number(cooldownMs) || 0);
        }
      },
      getStatus() {
        return { sourceCount: failures.size, probeCount: [...failures.values()].filter((state) => state.probeActive).length };
      }
    };
  }
  function getWorkerRuntimeScope(pageWindow) {
    try {
      return new URL(pageWindow?.location?.href || "https://www.twitch.tv/").pathname || "/";
    } catch {
      return "/";
    }
  }
  function detectEnvironment(env = {}) {
    const hasExportFunction = typeof env.exportFunction === "function" || env.exportFunction === void 0 && typeof exportFunction === "function";
    const hasCloneInto = typeof env.cloneInto === "function" || env.cloneInto === void 0 && typeof cloneInto === "function";
    const ua = typeof env.userAgent === "string" ? env.userAgent : typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
    const uaData = env.userAgentData !== void 0 ? env.userAgentData : typeof navigator !== "undefined" ? navigator.userAgentData : null;
    const hasChromiumUaData = Array.isArray(uaData?.brands) && uaData.brands.some((b) => /Chrom|Edge|Brave|Opera|Vivaldi/i.test(b?.brand || ""));
    const isChromiumUa = /Chrome\/\d+|Chromium\/\d+|Edg\/\d+|OPR\/\d+|Vivaldi\/\d+|Brave\/\d+/i.test(ua);
    const isFirefoxUa = /Firefox\/\d+/i.test(ua) && !isChromiumUa && !hasChromiumUaData;
    let browserFamily = "unknown";
    if (hasChromiumUaData || isChromiumUa) {
      browserFamily = "chromium";
    } else if (isFirefoxUa) {
      browserFamily = "firefox";
    }
    const isFirefox = browserFamily === "firefox";
    const hasXrayWrappers = isFirefox && (hasExportFunction || hasCloneInto);
    const workerStrategy = hasXrayWrappers ? "firefox-xray-safe" : isFirefox ? "firefox-standard" : "standard-wrapped";
    return {
      isFirefox,
      hasXrayWrappers,
      hasExportFunction,
      hasCloneInto,
      browserFamily,
      workerStrategy
    };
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
  function toPagePromise(pageWindow, promiseLike) {
    const PagePromise = pageWindow?.Promise || Promise;
    if (promiseLike instanceof PagePromise) {
      return promiseLike;
    }
    return new PagePromise((resolve, reject) => {
      Promise.resolve(promiseLike).then(resolve, reject);
    });
  }
  function cloneHeadersForPage(pageWindow, headers) {
    const PageHeaders = pageWindow?.Headers;
    if (!headers) return void 0;
    if (PageHeaders) {
      try {
        if (headers instanceof PageHeaders) {
          return headers;
        }
        const out = new PageHeaders();
        if (typeof headers.forEach === "function") {
          headers.forEach((value, key) => {
            out.append(key, value);
          });
          return out;
        }
      } catch {
      }
    }
    try {
      return typeof headers.entries === "function" ? [...headers.entries()] : headers;
    } catch {
      return void 0;
    }
  }
  function toPageResponse(pageWindow, response, logger) {
    const PageResponse = pageWindow?.Response;
    if (!PageResponse || !response || response instanceof PageResponse) {
      return response;
    }
    if (response.type === "opaque" || response.type === "opaqueredirect" || response.status === 0 || response.bodyUsed) {
      return response;
    }
    const status = typeof response.status === "number" ? response.status : 200;
    const statusText = typeof response.statusText === "string" ? response.statusText : "";
    const headers = cloneHeadersForPage(pageWindow, response.headers);
    if (NULL_BODY_STATUSES.has(status)) {
      return new PageResponse(null, { status, statusText, headers });
    }
    if (response.body) {
      try {
        return new PageResponse(response.body, { status, statusText, headers });
      } catch {
      }
    }
    return response.arrayBuffer().then(
      (buffer) => new PageResponse(buffer, {
        status,
        statusText,
        headers
      }),
      (err) => {
        logger?.debug?.("FirefoxFix", `Cross-realm response read failed: ${err?.message || err}`);
        throw err;
      }
    );
  }
  function createManagedBlobUrl(blob, { URLRef = URL, delayMs = DEFAULT_FIREFOX_BLOB_REVOKE_DELAY_MS } = {}) {
    const url = URLRef.createObjectURL(blob);
    let revoked = false;
    let timerId = null;
    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (revoked) return false;
      revoked = true;
      try {
        URLRef.revokeObjectURL(url);
      } catch {
      }
      return true;
    };
    if (Number.isFinite(delayMs) && delayMs >= 0) {
      timerId = setTimeout(cleanup, delayMs);
      if (typeof timerId?.unref === "function") {
        timerId.unref();
      }
    }
    return {
      url,
      cleanup,
      isRevoked: () => revoked
    };
  }
  function createBlobSourceTracker(pageWindow, { maxEntries = 16, ttlMs = 3e4 } = {}) {
    const NativeBlob = pageWindow?.Blob;
    const PageURL = pageWindow?.URL;
    const ProxyCtor = pageWindow?.Proxy || (typeof Proxy === "function" ? Proxy : null);
    if (typeof NativeBlob !== "function" || !PageURL || typeof PageURL.createObjectURL !== "function" || !ProxyCtor) {
      return {
        consume: () => null,
        size: () => 0
      };
    }
    const blobToSource = /* @__PURE__ */ new WeakMap();
    const urlToSource = /* @__PURE__ */ new Map();
    const deleteUrlEntry = (url) => {
      const entry = urlToSource.get(url);
      if (!entry) return null;
      if (entry.timerId !== void 0) {
        clearTimeout(entry.timerId);
      }
      urlToSource.delete(url);
      return entry.source;
    };
    try {
      const BlobProxy = new ProxyCtor(NativeBlob, {
        construct(target, args, newTarget) {
          const instance = Reflect.construct(target, args, newTarget);
          try {
            const parts = args?.[0];
            const opts = args?.[1];
            const typeStr = opts?.type ? String(opts.type) : "";
            const isJsOrUntyped = !typeStr || /javascript|ecmascript/i.test(typeStr);
            if (isJsOrUntyped && Array.isArray(parts) && parts.length > 0 && parts.every((p) => typeof p === "string")) {
              const combined = parts.join("");
              if (combined.length > 0 && combined.length <= 10 * 1024 * 1024) {
                blobToSource.set(instance, combined);
              }
            }
          } catch {
          }
          return instance;
        }
      });
      pageWindow.Blob = BlobProxy;
    } catch {
    }
    const nativeCreateObjectURL = PageURL.createObjectURL.bind(PageURL);
    const trackedCreateObjectURL = function trackedCreateObjectURL2(obj) {
      const url = nativeCreateObjectURL(obj);
      try {
        const source = obj && typeof obj === "object" ? blobToSource.get(obj) : null;
        if (typeof source === "string" && typeof url === "string" && url.startsWith("blob:")) {
          if (urlToSource.size >= maxEntries) {
            const oldestKey = urlToSource.keys().next().value;
            if (oldestKey) deleteUrlEntry(oldestKey);
          }
          const timerId = setTimeout(() => deleteUrlEntry(url), ttlMs);
          if (typeof timerId?.unref === "function") {
            timerId.unref();
          }
          urlToSource.set(url, { source, timerId });
        }
      } catch {
      }
      return url;
    };
    try {
      exportToPage(trackedCreateObjectURL, PageURL, "createObjectURL");
    } catch {
    }
    return {
      consume: (url) => {
        if (typeof url !== "string") return null;
        return deleteUrlEntry(url);
      },
      size: () => urlToSource.size
    };
  }
  function createBlobRevokeGuard(pageWindow, { maxDeferMs = 5e3 } = {}) {
    const PageURL = pageWindow?.URL || (typeof URL !== "undefined" ? URL : null);
    if (!PageURL || typeof PageURL.revokeObjectURL !== "function") {
      return {
        protect: () => {
        },
        release: () => {
        }
      };
    }
    const nativeRevoke = PageURL.revokeObjectURL.bind(PageURL);
    const protectedUrls = /* @__PURE__ */ new Set();
    const requestedRevokes = /* @__PURE__ */ new Map();
    const performRevoke = (url) => {
      const timerId = requestedRevokes.get(url);
      if (timerId !== void 0) {
        clearTimeout(timerId);
        requestedRevokes.delete(url);
      }
      protectedUrls.delete(url);
      try {
        nativeRevoke(url);
      } catch {
      }
    };
    const guardedRevoke = function guardedRevokeObjectURL(url) {
      const urlStr = url instanceof URL ? url.href : String(url ?? "");
      if (protectedUrls.has(urlStr)) {
        if (!requestedRevokes.has(urlStr)) {
          const timerId = setTimeout(() => performRevoke(urlStr), maxDeferMs);
          if (typeof timerId?.unref === "function") {
            timerId.unref();
          }
          requestedRevokes.set(urlStr, timerId);
        }
        return;
      }
      nativeRevoke(url);
    };
    try {
      exportToPage(guardedRevoke, PageURL, "revokeObjectURL");
    } catch {
    }
    return {
      protect: (url) => {
        if (typeof url === "string" && url.startsWith("blob:")) {
          protectedUrls.add(url);
        }
      },
      release: (url) => {
        if (!url) return;
        protectedUrls.delete(url);
        if (requestedRevokes.has(url)) {
          performRevoke(url);
        }
      }
    };
  }
  function createFirefoxSafeWorkerProxy(OriginalWorker, wrapWorkerScript, logger, options = {}) {
    const pageWindow = options.pageWindow ?? (typeof unsafeWindow !== "undefined" ? unsafeWindow : globalThis);
    const PageBlob = options.BlobRef ?? pageWindow?.Blob ?? Blob;
    const PageURL = options.URLRef ?? pageWindow?.URL ?? URL;
    const revokeDelayMs = options.revokeDelayMs ?? DEFAULT_FIREFOX_BLOB_REVOKE_DELAY_MS;
    const maxWrapFailures = options.maxWrapFailures ?? DEFAULT_MAX_WRAP_FAILURES;
    const runtimeCircuit = options.runtimeCircuit ?? createWorkerRuntimeCircuit({
      now: options.now ?? Date.now,
      cooldownMs: options.runtimeRetryMs ?? DEFAULT_WORKER_RUNTIME_RETRY_MS
    });
    const revokeGuard = options.revokeGuard ?? createBlobRevokeGuard(pageWindow);
    const blobTracker = options.blobTracker ?? null;
    const env = options.env ?? detectEnvironment();
    const onModeChange = typeof options.onModeChange === "function" ? options.onModeChange : null;
    const isReadyMessage = typeof options.isReadyMessage === "function" ? options.isReadyMessage : (event) => event?.data?.type === WORKER_READY_TYPE;
    let wrapFailures = 0;
    let circuitOpen = false;
    let persistentPassthrough = false;
    let loggedPassthrough = false;
    let loggedRuntimeError = false;
    let interceptionMode = "worker-and-main";
    let activeWrappedWorkers = 0;
    let readyWorkers = 0;
    let runtimeFailedWorkers = 0;
    let failedInitWorkers = 0;
    let nativePassthroughWorkers = 0;
    function setPassthroughMode(reason) {
      if (reason !== "fatal-media-worker-runtime-error") persistentPassthrough = true;
      interceptionMode = "restricted-main-thread-only";
      onModeChange?.(interceptionMode);
      if (!loggedPassthrough) {
        loggedPassthrough = true;
        logger?.warn?.("FirefoxFix", `Worker interception degraded to ${interceptionMode} (${reason})`);
      }
    }
    function restoreWorkerModeIfHealthy() {
      if (persistentPassthrough || circuitOpen || runtimeCircuit.getStatus().sourceCount > 0) return;
      if (interceptionMode === "worker-and-main") return;
      interceptionMode = "worker-and-main";
      onModeChange?.(interceptionMode);
    }
    function getInterceptionStatus() {
      let workerState = "uninitialized";
      if (readyWorkers > 0) {
        workerState = "ready";
      } else if (activeWrappedWorkers > 0) {
        workerState = "uninitialized";
      } else if (runtimeFailedWorkers > 0) {
        workerState = "runtime-failed";
      } else if (failedInitWorkers > 0) {
        workerState = "init-failed";
      } else if (nativePassthroughWorkers > 0) {
        workerState = "native-passthrough";
      }
      return {
        strategy: interceptionMode,
        workerState,
        activeWrappedWorkers,
        readyWorkers,
        failedInitWorkers,
        runtimeFailedWorkers,
        nativePassthroughWorkers,
        circuitOpen
      };
    }
    function FirefoxSafeWorker(scriptURL, workerOptions) {
      const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
      const runtimeScope = getWorkerRuntimeScope(pageWindow);
      if (workerOptions?.type === "module") {
        nativePassthroughWorkers += 1;
        return new OriginalWorker(scriptURL, workerOptions);
      }
      if (circuitOpen) {
        nativePassthroughWorkers += 1;
        return new OriginalWorker(scriptURL, workerOptions);
      }
      if (runtimeCircuit.shouldPassThrough(urlString, runtimeScope)) {
        nativePassthroughWorkers += 1;
        return new OriginalWorker(scriptURL, workerOptions);
      }
      let inlineSource = null;
      if (env.isFirefox && env.hasXrayWrappers && urlString.startsWith("blob:")) {
        inlineSource = blobTracker?.consume(urlString) ?? null;
        if (!inlineSource) {
          nativePassthroughWorkers += 1;
          setPassthroughMode("xray-blob-worker");
          return new OriginalWorker(scriptURL, workerOptions);
        }
      }
      let worker = null;
      let managedBlob = null;
      let bootstrapReady = false;
      let countedFailure = false;
      let initErrorRemoved = false;
      let isWrappedActive = false;
      let isWorkerReady = false;
      const isBlobTarget = urlString.startsWith("blob:");
      const deactivateWorker = () => {
        if (isWrappedActive) {
          isWrappedActive = false;
          activeWrappedWorkers = Math.max(0, activeWrappedWorkers - 1);
        }
        if (isWorkerReady) {
          isWorkerReady = false;
          readyWorkers = Math.max(0, readyWorkers - 1);
        }
      };
      const cleanupInit = () => {
        managedBlob?.cleanup();
        if (isBlobTarget) {
          revokeGuard.release(urlString);
        }
        if (worker && !initErrorRemoved) {
          initErrorRemoved = true;
          worker.removeEventListener?.("message", onReadyMessage);
        }
      };
      const onReadyMessage = (event) => {
        if (!isReadyMessage(event)) return;
        if (!bootstrapReady) {
          bootstrapReady = true;
          runtimeCircuit.markReady(urlString, runtimeScope);
          if (isWrappedActive && !isWorkerReady) {
            isWorkerReady = true;
            readyWorkers += 1;
          }
          restoreWorkerModeIfHealthy();
        }
        cleanupInit();
      };
      const onError = (event) => {
        const msg = event?.message || "unknown";
        const scheme = urlString.startsWith("blob:") ? "blob:" : "url";
        if (!bootstrapReady) {
          runtimeCircuit.markProbeFailed(urlString, runtimeScope);
          cleanupInit();
          deactivateWorker();
          if (!countedFailure) {
            countedFailure = true;
            failedInitWorkers += 1;
            wrapFailures += 1;
            if (wrapFailures >= maxWrapFailures) {
              circuitOpen = true;
              setPassthroughMode("circuit-breaker-open");
            }
            logger?.warn?.(
              "FirefoxFix",
              `Wrapped Worker init error (${scheme}): ${msg} (failures: ${wrapFailures}/${maxWrapFailures})`
            );
          }
          try {
            worker?.terminate?.();
          } catch {
          }
        } else if (isFatalMediaWorkerError(event)) {
          deactivateWorker();
          runtimeFailedWorkers += 1;
          if (!circuitOpen) setPassthroughMode("fatal-media-worker-runtime-error");
          runtimeCircuit.markFatal(urlString, runtimeScope);
          logger?.warn?.("FirefoxFix", `Fatal media Worker runtime error detected (${scheme}); this page/source is temporarily isolated`);
        } else if (!loggedRuntimeError) {
          loggedRuntimeError = true;
          logger?.debug?.("FirefoxFix", `Wrapped Worker runtime error (${scheme}): ${msg}`);
        }
      };
      try {
        const wrapped = wrapWorkerScript(urlString, workerOptions, inlineSource);
        if (!wrapped || typeof wrapped.bootstrapCode !== "string") {
          nativePassthroughWorkers += 1;
          return new OriginalWorker(scriptURL, workerOptions);
        }
        const blobParts = typeof cloneInto === "function" ? cloneInto([wrapped.bootstrapCode], pageWindow) : [wrapped.bootstrapCode];
        const blob = new PageBlob(blobParts, {
          type: "application/javascript"
        });
        managedBlob = createManagedBlobUrl(blob, {
          URLRef: PageURL,
          delayMs: revokeDelayMs
        });
        if (isBlobTarget) {
          revokeGuard.protect(urlString);
        }
        worker = new OriginalWorker(managedBlob.url, workerOptions);
        isWrappedActive = true;
        activeWrappedWorkers += 1;
        worker.addEventListener("error", onError);
        worker.addEventListener("message", onReadyMessage);
        if (typeof worker.terminate === "function") {
          const nativeTerminate = worker.terminate.bind(worker);
          try {
            const wrappedTerminate = () => {
              cleanupInit();
              deactivateWorker();
              worker.removeEventListener?.("error", onError);
              return nativeTerminate();
            };
            exportToPage(wrappedTerminate, worker, "terminate");
          } catch {
          }
        }
        wrapped.onWorkerCreated?.(worker);
        return worker;
      } catch (err) {
        runtimeCircuit.markProbeFailed(urlString, runtimeScope);
        cleanupInit();
        deactivateWorker();
        try {
          worker?.terminate?.();
        } catch {
        }
        if (!countedFailure) {
          countedFailure = true;
          failedInitWorkers += 1;
          wrapFailures += 1;
          if (wrapFailures >= maxWrapFailures) {
            circuitOpen = true;
            setPassthroughMode("sync-wrap-failures");
          }
        }
        logger?.warn?.(
          "FirefoxFix",
          `Worker wrap failed synchronously, falling back to native Worker: ${err?.message || err}`
        );
        nativePassthroughWorkers += 1;
        return new OriginalWorker(scriptURL, workerOptions);
      }
    }
    try {
      FirefoxSafeWorker.prototype = OriginalWorker.prototype;
    } catch {
    }
    const exported = exportToPage(FirefoxSafeWorker, pageWindow, "Worker");
    exported.getInterceptionMode = () => interceptionMode;
    exported.getInterceptionStatus = getInterceptionStatus;
    return exported;
  }
  function installMainThreadFallbackHooks({ pageWindow, hookedFetch, installXhr, logger }) {
    const nativeFetch = pageWindow?.fetch;
    const xhrProto = pageWindow?.XMLHttpRequest?.prototype;
    const nativeXhr = xhrProto ? {
      open: xhrProto.open,
      send: xhrProto.send,
      abort: xhrProto.abort,
      setRequestHeader: xhrProto.setRequestHeader
    } : null;
    try {
      const wrappedFetch = function firefoxSafeFetch(input, init) {
        const resultPromise = Promise.resolve(hookedFetch(input, init)).then(
          (res) => toPageResponse(pageWindow, res, logger)
        );
        return toPagePromise(pageWindow, resultPromise);
      };
      exportToPage(wrappedFetch, pageWindow, "fetch");
    } catch (err) {
      logger?.warn?.("FirefoxFix", `Main-thread fetch fallback hook failed: ${err?.message || err}`);
    }
    try {
      installXhr();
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
      logger?.warn?.("FirefoxFix", `Main-thread XHR fallback hook failed: ${err?.message || err}`);
    }
    const installedFetch = pageWindow?.fetch;
    const installedXhr = xhrProto ? {
      open: xhrProto.open,
      send: xhrProto.send,
      abort: xhrProto.abort,
      setRequestHeader: xhrProto.setRequestHeader
    } : null;
    return () => {
      if (pageWindow?.fetch === installedFetch) pageWindow.fetch = nativeFetch;
      if (!xhrProto || !nativeXhr || !installedXhr) return;
      for (const key of Object.keys(nativeXhr)) {
        if (xhrProto[key] === installedXhr[key]) xhrProto[key] = nativeXhr[key];
      }
    };
  }

  // src/core/hooks.js
  var WORKER_MSG_TYPE = "__TWITCH_ADBLOCK_PROCESS_M3U8__";
  var WORKER_RES_TYPE = "__TWITCH_ADBLOCK_M3U8_RESULT__";
  var WORKER_CANCEL_TYPE = "__TWITCH_ADBLOCK_CANCEL_M3U8__";
  var SEGMENT_EXT_REGEX = /\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;
  var USHER_MASTER_REGEX = /usher\.ttvnw\.net\/api\/(?:v\d+\/)?channel\/hls\//i;
  function isUsherMasterUrl(url) {
    return typeof url === "string" && USHER_MASTER_REGEX.test(url);
  }
  function isMediaPlaylistUrl(url) {
    if (typeof url !== "string" || url.length === 0) return false;
    if (isUsherMasterUrl(url) || SEGMENT_EXT_REGEX.test(url)) return false;
    const lower = url.toLowerCase();
    const isTwitchHost = lower.includes("ttvnw.net/") || lower.includes("twitch.tv/");
    if (!isTwitchHost) return false;
    return lower.includes("/v1/playlist/") || lower.includes(".m3u8");
  }
  function isAdTrackingUrl(url) {
    return typeof url === "string" && url.toLowerCase().includes("edge.ads.twitch.tv");
  }
  function resolveFetchUrl(input, baseHref) {
    let raw = "";
    if (typeof input === "string") {
      raw = input;
    } else if (input && typeof input === "object") {
      if (typeof input.url === "string") raw = input.url;
      else if (typeof input.href === "string") raw = input.href;
    }
    if (!raw) return "";
    if (baseHref) {
      try {
        return new URL(raw, baseHref).href;
      } catch {
        return raw;
      }
    }
    return raw;
  }
  function createAbortError(message = "Aborted") {
    const err = new Error(message);
    err.name = "AbortError";
    return err;
  }
  function getRequestMethod(input, init) {
    const raw = init?.method ?? (input && typeof input === "object" ? input.method : void 0) ?? "GET";
    return String(raw).toUpperCase();
  }
  function resolveEffectiveSignal(input, init) {
    if (init != null && init.signal !== void 0) {
      return init.signal;
    }
    return input && typeof input === "object" ? input.signal : void 0;
  }
  function throwIfAborted(signal) {
    if (signal?.aborted) {
      throw signal.reason !== void 0 ? signal.reason : createAbortError();
    }
  }
  function formatSafeTrackingTarget(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.host}${parsed.pathname}`;
    } catch {
      return "tracking-endpoint";
    }
  }
  function buildWorkerBootstrap(originalUrl, inlineSource = null) {
    return `
    (() => {
      const nativeFetch = self.fetch.bind(self);
      const pending = new Map();
      const segExtRegex = /\\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;
      let seq = 0;

      const usherMasterRegex = /usher\\.ttvnw\\.net\\/api\\/(?:v\\d+\\/)?channel\\/hls\\//i;

      function resolveWorkerUrl(input) {
        let raw = '';
        if (typeof input === 'string') {
          raw = input;
        } else if (input && typeof input === 'object') {
          if (typeof input.url === 'string') raw = input.url;
          else if (typeof input.href === 'string') raw = input.href;
        }
        if (!raw) return '';
        try {
          return new URL(raw, self.location && self.location.href ? self.location.href : undefined).href;
        } catch {
          return raw;
        }
      }

      function isMasterUrl(url) {
        return typeof url === 'string' && usherMasterRegex.test(url);
      }

      function isPlaylistUrl(url) {
        if (!url || segExtRegex.test(url)) return false;
        const lower = url.toLowerCase();
        if (!lower.includes('ttvnw.net/') && !lower.includes('twitch.tv/')) return false;
        return isMasterUrl(url) || lower.includes('/v1/playlist/') || lower.includes('.m3u8');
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

      const BRIDGE_TIMEOUTS = {
        'master-proxy': 8000,
        media: 6000,
        master: 3000,
      };

      function createWorkerAbortError(reason) {
        if (reason !== undefined) return reason;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        return err;
      }

      function processInMainThread(kind, url, text, signal) {
        if (signal && signal.aborted) {
          return Promise.reject(createWorkerAbortError(signal.reason));
        }

        return new Promise((resolve, reject) => {
          const id = ++seq;
          const timeoutMs = BRIDGE_TIMEOUTS[kind] || 5000;
          let settled = false;

          const cleanup = () => {
            clearTimeout(timer);
            if (signal && typeof signal.removeEventListener === 'function') {
              signal.removeEventListener('abort', onAbort);
            }
          };

          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            pending.delete(id);
            try {
              self.postMessage({ type: '${WORKER_CANCEL_TYPE}', id });
            } catch {
              // Ignore postMessage failure on terminated worker
            }
            reject(createWorkerAbortError(signal && signal.reason));
          };

          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            pending.delete(id);
            try {
              self.postMessage({ type: '${WORKER_CANCEL_TYPE}', id });
            } catch {
              // Ignore postMessage failure
            }
            resolve({ text, timedOut: true });
          }, timeoutMs);

          if (signal && typeof signal.addEventListener === 'function') {
            signal.addEventListener('abort', onAbort, { once: true });
          }

          pending.set(id, (result) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
          });

          try {
            self.postMessage({ type: '${WORKER_MSG_TYPE}', id, kind, url, text });
          } catch {
            if (settled) return;
            settled = true;
            cleanup();
            pending.delete(id);
            resolve({ text, postError: true });
          }
        });
      }

      function sanitizeRewrittenHeaders(headers) {
        const out = new Headers(headers || undefined);
        out.delete('content-length');
        out.delete('content-encoding');
        out.delete('transfer-encoding');
        if (!out.has('content-type')) {
          out.set('content-type', 'application/vnd.apple.mpegurl');
        }
        return out;
      }

      self.fetch = async function patchedWorkerFetch(input, init) {
        const effectiveSignal =
          init != null && init.signal !== undefined
            ? init.signal
            : (input && typeof input === 'object' ? input.signal : undefined);
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }
        const url = resolveWorkerUrl(input);
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();

        if (url.toLowerCase().includes('edge.ads.twitch.tv')) {
          return new Response(null, { status: 204 });
        }

        let attemptedMasterProxy = false;
        if (method === 'GET' && isMasterUrl(url)) {
          attemptedMasterProxy = true;
          const proxyResult = await processInMainThread('master-proxy', url, null, effectiveSignal);
          if (effectiveSignal && effectiveSignal.aborted) {
            throw createWorkerAbortError(effectiveSignal.reason);
          }
          if (proxyResult && typeof proxyResult.text === 'string') {
            return new Response(proxyResult.text, {
              status: 200,
              headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            });
          }
        }

        const response = await nativeFetch(input, init);
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }
        const effectiveUrl = (response && response.url) ? resolveWorkerUrl(response.url) : url;
        if (method !== 'GET' || (!isPlaylistUrl(url) && !isPlaylistUrl(effectiveUrl)) || !response.ok) {
          return response;
        }

        const originalText = await response.text();
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }
        const effectiveIsMaster = isMasterUrl(effectiveUrl);
        if (!attemptedMasterProxy && effectiveIsMaster) {
          const proxyResult = await processInMainThread('master-proxy', effectiveUrl, null, effectiveSignal);
          if (effectiveSignal && effectiveSignal.aborted) {
            throw createWorkerAbortError(effectiveSignal.reason);
          }
          if (proxyResult && typeof proxyResult.text === 'string') {
            return new Response(proxyResult.text, {
              status: 200,
              headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            });
          }
        }
        const kind = (effectiveIsMaster || isMasterUrl(url)) ? 'master' : 'media';
        const processed = await processInMainThread(kind, effectiveUrl || url, originalText, effectiveSignal);
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }

        const outText = typeof processed?.text === 'string' ? processed.text : originalText;
        if (outText === originalText) {
          return new Response(originalText, {
            status: response.status,
            statusText: response.statusText,
            headers: sanitizeRewrittenHeaders(response.headers),
          });
        }
        return new Response(outText, {
          status: response.status,
          statusText: response.statusText,
          headers: sanitizeRewrittenHeaders(response.headers),
        });
      };

      ${typeof inlineSource === "string" ? `})();
${inlineSource}
;self.postMessage({ type: '${WORKER_READY_TYPE}' });` : `importScripts(${JSON.stringify(originalUrl)});
      self.postMessage({ type: '${WORKER_READY_TYPE}' });
    })();`}
  `;
  }
  var SYNTHETIC_XHR_PROPS = [
    "readyState",
    "status",
    "statusText",
    "responseText",
    "response",
    "responseURL",
    "getResponseHeader",
    "getAllResponseHeaders"
  ];
  var FORBIDDEN_OR_STALE_HEADERS = /* @__PURE__ */ new Set([
    "content-length",
    "content-encoding",
    "transfer-encoding",
    "set-cookie",
    "set-cookie2"
  ]);
  var xhrStateMap = /* @__PURE__ */ new WeakMap();
  function getXhrState(xhr) {
    let state = xhrStateMap.get(xhr);
    if (!state) {
      state = {
        generation: 0,
        method: "GET",
        url: "",
        async: true,
        hasCredentialsInOpen: false,
        requestHeaders: [],
        activeCtx: null
      };
      xhrStateMap.set(xhr, state);
    }
    return state;
  }
  function isXhrCtxValid(xhr, ctx) {
    const state = xhrStateMap.get(xhr);
    return Boolean(
      state && state.generation === ctx.generation && state.activeCtx === ctx && !ctx.aborted && !ctx.timedOut && !ctx.finalized
    );
  }
  function invalidateXhrCtx(state) {
    const prev = state.activeCtx;
    if (!prev) return;
    state.activeCtx = null;
    prev.aborted = true;
    if (prev.timeoutId) {
      clearTimeout(prev.timeoutId);
      prev.timeoutId = null;
    }
    try {
      prev.controller.abort();
    } catch {
    }
  }
  function resetSyntheticXhrProps(xhr) {
    for (const prop of SYNTHETIC_XHR_PROPS) {
      if (Object.prototype.hasOwnProperty.call(xhr, prop)) {
        try {
          delete xhr[prop];
        } catch {
        }
      }
    }
  }
  function resolveXhrUrl(rawUrl, pageWindow) {
    const str = rawUrl instanceof URL ? rawUrl.href : String(rawUrl ?? "");
    try {
      return new URL(str, pageWindow?.location?.href || void 0).href;
    } catch {
      return str;
    }
  }
  function installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger }) {
    const XHR = pageWindow.XMLHttpRequest;
    if (typeof XHR !== "function") return;
    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;
    const nativeAbort = XHR.prototype.abort;
    const nativeSetRequestHeader = XHR.prototype.setRequestHeader;
    const hookedOpen = function hookedOpen2(method, url, async = true, user, password) {
      const state = getXhrState(this);
      state.generation += 1;
      invalidateXhrCtx(state);
      resetSyntheticXhrProps(this);
      state.method = typeof method === "string" ? method.toUpperCase() : "GET";
      state.url = resolveXhrUrl(url, pageWindow);
      state.async = async !== false;
      state.hasCredentialsInOpen = user != null || password != null;
      state.requestHeaders = [];
      return nativeOpen.call(this, method, url, async, user, password);
    };
    const hookedSetRequestHeader = typeof nativeSetRequestHeader === "function" ? function hookedSetRequestHeader2(name, value) {
      const state = getXhrState(this);
      if (typeof name === "string") state.requestHeaders.push([name, String(value)]);
      return nativeSetRequestHeader.call(this, name, value);
    } : null;
    const hookedAbort = function hookedAbort2() {
      const state = getXhrState(this);
      invalidateXhrCtx(state);
      return nativeAbort.call(this);
    };
    const hookedSend = function hookedSend2(body) {
      const cfg = configStore.get();
      const state = getXhrState(this);
      const url = state.url;
      const isSupportedMethod = state.method === "GET" || state.method === "HEAD";
      const isTextResponse = !this.responseType || this.responseType === "text";
      if (!cfg.enabled || !state.async || state.hasCredentialsInOpen || !isSupportedMethod || body != null || !isTextResponse) {
        return nativeSend.call(this, body);
      }
      if (cfg.strictMode && isAdTrackingUrl(url)) {
        engine.recordPlayerRequestIntercepted?.();
        logger.debug("Hooks", `Blocked XHR ad tracking request: ${formatSafeTrackingTarget(url)} (reason=ad-tracking-domain)`);
        const ctx2 = {
          generation: state.generation,
          controller: new AbortController(),
          timeoutId: null,
          aborted: false,
          timedOut: false,
          finalized: false
        };
        state.activeCtx = ctx2;
        completeSyntheticXhr(this, ctx2, { status: 204, statusText: "No Content", text: "" });
        return void 0;
      }
      const isMaster = isUsherMasterUrl(url);
      const isMedia = !isMaster && isMediaPlaylistUrl(url);
      if (!isMaster && !isMedia) {
        return nativeSend.call(this, body);
      }
      engine.recordPlayerRequestIntercepted?.();
      if (isMaster) {
        engine.recordHookEvent?.("masterXhr");
      } else {
        engine.recordHookEvent?.("mediaXhr");
      }
      const ctx = {
        generation: state.generation,
        controller: new AbortController(),
        requestEpoch: engine.channelEpoch,
        timeoutId: null,
        aborted: false,
        timedOut: false,
        finalized: false
      };
      state.activeCtx = ctx;
      if (typeof this.timeout === "number" && this.timeout > 0) {
        ctx.timeoutId = setTimeout(() => {
          if (!isXhrCtxValid(this, ctx)) return;
          ctx.timedOut = true;
          ctx.timeoutId = null;
          try {
            ctx.controller.abort();
          } catch {
          }
          completeSyntheticXhrTerminal(this, ctx, "timeout");
        }, this.timeout);
      }
      const headersInit = state.requestHeaders.length > 0 ? state.requestHeaders : void 0;
      const credentials = this.withCredentials ? "include" : "same-origin";
      (async () => {
        try {
          if (isMaster && state.method === "GET") {
            const cleanMaster = await (engine.tryAcquireCleanMaster?.(url, { signal: ctx.controller.signal }) ?? engine.tryFetchMasterViaProxy(url, { signal: ctx.controller.signal }));
            if (!isXhrCtxValid(this, ctx)) return;
            if (cleanMaster !== null) {
              completeSyntheticXhr(this, ctx, {
                status: 200,
                statusText: "OK",
                text: cleanMaster,
                responseURL: url
              });
              return;
            }
          }
          const res = await nativeFetch(url, {
            method: state.method,
            headers: headersInit,
            credentials,
            signal: ctx.controller.signal
          });
          if (!isXhrCtxValid(this, ctx)) return;
          const isNullBody = state.method === "HEAD" || res.status === 204 || res.status === 205 || res.status === 304;
          const rawText = isNullBody ? "" : await res.text();
          if (!isXhrCtxValid(this, ctx)) return;
          const effectiveUrl = res.url ? resolveXhrUrl(res.url, pageWindow) : url;
          const effectiveIsMaster = isMaster || isUsherMasterUrl(effectiveUrl);
          if (!effectiveIsMaster && ctx.requestEpoch !== engine.channelEpoch) {
            completeSyntheticXhr(this, ctx, {
              status: res.status,
              statusText: res.statusText || "OK",
              text: rawText,
              responseURL: res.url || url,
              headers: res.headers
            });
            return;
          }
          if (!isMaster && effectiveIsMaster) {
            engine.recordHookEvent?.("redirectedMaster");
            if (res.ok && state.method === "GET") {
              const cleanMaster = await (engine.tryAcquireCleanMaster?.(effectiveUrl, { signal: ctx.controller.signal }) ?? engine.tryFetchMasterViaProxy(effectiveUrl, { signal: ctx.controller.signal }));
              if (!isXhrCtxValid(this, ctx)) return;
              if (cleanMaster !== null) {
                completeSyntheticXhr(this, ctx, {
                  status: 200,
                  statusText: "OK",
                  text: cleanMaster,
                  responseURL: effectiveUrl
                });
                return;
              }
            }
          }
          const finalText = res.ok && rawText && state.method === "GET" ? effectiveIsMaster ? engine.processMasterPlaylist(effectiveUrl, rawText, { signal: ctx.controller.signal }) : await engine.processMediaPlaylist(effectiveUrl, rawText, {
            signal: ctx.controller.signal
          }) : rawText;
          if (!isXhrCtxValid(this, ctx)) return;
          completeSyntheticXhr(this, ctx, {
            status: res.status,
            statusText: res.statusText || "OK",
            text: finalText,
            responseURL: res.url || url,
            headers: res.headers
          });
        } catch (err) {
          if (!isXhrCtxValid(this, ctx) || err?.name === "AbortError") return;
          logger.debug("Hooks", `XHR playlist hook error: ${err?.message}`);
          completeSyntheticXhrTerminal(this, ctx, "error");
        } finally {
          if (ctx.timeoutId) {
            clearTimeout(ctx.timeoutId);
            ctx.timeoutId = null;
          }
          if (state.activeCtx === ctx && (ctx.aborted || ctx.timedOut || ctx.finalized)) {
            state.activeCtx = null;
          }
        }
      })();
      return void 0;
    };
    try {
      XHR.prototype.open = hookedOpen;
      if (hookedSetRequestHeader) XHR.prototype.setRequestHeader = hookedSetRequestHeader;
      XHR.prototype.abort = hookedAbort;
      XHR.prototype.send = hookedSend;
    } catch (error) {
      if (XHR.prototype.open === hookedOpen) XHR.prototype.open = nativeOpen;
      if (XHR.prototype.send === hookedSend) XHR.prototype.send = nativeSend;
      if (XHR.prototype.abort === hookedAbort) XHR.prototype.abort = nativeAbort;
      if (hookedSetRequestHeader && XHR.prototype.setRequestHeader === hookedSetRequestHeader) {
        XHR.prototype.setRequestHeader = nativeSetRequestHeader;
      }
      throw error;
    }
    const installed = {
      open: hookedOpen,
      send: hookedSend,
      abort: hookedAbort,
      setRequestHeader: hookedSetRequestHeader
    };
    return () => {
      if (XHR.prototype.open === installed.open) XHR.prototype.open = nativeOpen;
      if (XHR.prototype.send === installed.send) XHR.prototype.send = nativeSend;
      if (XHR.prototype.abort === installed.abort) XHR.prototype.abort = nativeAbort;
      if (typeof nativeSetRequestHeader === "function" && XHR.prototype.setRequestHeader === installed.setRequestHeader) {
        XHR.prototype.setRequestHeader = nativeSetRequestHeader;
      }
    };
  }
  function createXhrProgressEvent(type, loaded = 0, total = 0) {
    if (typeof ProgressEvent === "function") {
      return new ProgressEvent(type, { lengthComputable: total > 0, loaded, total });
    }
    return new Event(type);
  }
  function completeSyntheticXhrTerminal(xhr, ctx, eventName) {
    const state = xhrStateMap.get(xhr);
    if (!state || state.generation !== ctx.generation || ctx.aborted || ctx.finalized) return;
    ctx.finalized = true;
    if (ctx.timeoutId) {
      clearTimeout(ctx.timeoutId);
      ctx.timeoutId = null;
    }
    if (state.activeCtx === ctx) {
      state.activeCtx = null;
    }
    let currentState = 4;
    Object.defineProperties(xhr, {
      readyState: { configurable: true, get: () => currentState },
      status: { configurable: true, get: () => 0 },
      statusText: { configurable: true, get: () => "" },
      responseText: { configurable: true, get: () => "" },
      response: { configurable: true, get: () => "" }
    });
    queueMicrotask(() => {
      const currentStateObj = xhrStateMap.get(xhr);
      if (!currentStateObj || currentStateObj.generation !== ctx.generation || ctx.aborted) return;
      xhr.dispatchEvent(new Event("readystatechange"));
      const checkAfter = xhrStateMap.get(xhr);
      if (!checkAfter || checkAfter.generation !== ctx.generation || ctx.aborted) return;
      xhr.dispatchEvent(createXhrProgressEvent(eventName, 0, 0));
      const checkEnd = xhrStateMap.get(xhr);
      if (!checkEnd || checkEnd.generation !== ctx.generation || ctx.aborted) return;
      xhr.dispatchEvent(createXhrProgressEvent("loadend", 0, 0));
    });
  }
  function completeSyntheticXhr(xhr, ctx, { status, statusText, text, responseURL = "", headers = null, onAvailable = null }) {
    if (!isXhrCtxValid(xhr, ctx)) return;
    ctx.finalized = true;
    if (ctx.timeoutId) {
      clearTimeout(ctx.timeoutId);
      ctx.timeoutId = null;
    }
    const state = xhrStateMap.get(xhr);
    if (state && state.activeCtx === ctx) {
      state.activeCtx = null;
    }
    let currentState = 1;
    const contentType = text.trimStart().startsWith("#EXTM3U") ? "application/vnd.apple.mpegurl" : "text/plain";
    const headerMap = /* @__PURE__ */ new Map();
    if (headers && typeof headers.forEach === "function") {
      headers.forEach((value, key) => {
        const lower = String(key).toLowerCase();
        if (!FORBIDDEN_OR_STALE_HEADERS.has(lower)) {
          headerMap.set(lower, String(value));
        }
      });
    }
    if (!headerMap.has("content-type") && status !== 204 && status !== 205 && status !== 304 && text.length > 0) {
      headerMap.set("content-type", contentType);
    }
    Object.defineProperties(xhr, {
      readyState: { configurable: true, get: () => currentState },
      status: { configurable: true, get: () => currentState >= 2 ? status : 0 },
      statusText: { configurable: true, get: () => currentState >= 2 ? statusText : "" },
      responseText: { configurable: true, get: () => currentState >= 3 ? text : "" },
      response: { configurable: true, get: () => currentState >= 3 ? text : "" },
      responseURL: { configurable: true, get: () => responseURL },
      getResponseHeader: {
        configurable: true,
        value: (name) => currentState >= 2 ? headerMap.get(String(name).toLowerCase()) ?? null : null
      },
      getAllResponseHeaders: {
        configurable: true,
        value: () => currentState >= 2 ? Array.from(headerMap.entries()).map(([k, v]) => `${k}: ${v}`).join("\r\n") + (headerMap.size ? "\r\n" : "") : ""
      }
    });
    let recordedAvailability = false;
    queueMicrotask(() => {
      for (const nextState of [2, 3, 4]) {
        const cur = xhrStateMap.get(xhr);
        if (!cur || cur.generation !== ctx.generation || ctx.aborted || ctx.timedOut) return;
        currentState = nextState;
        xhr.dispatchEvent(new Event("readystatechange"));
        if (nextState === 4 && !recordedAvailability) {
          recordedAvailability = true;
          onAvailable?.();
        }
      }
      const curLoad = xhrStateMap.get(xhr);
      if (!curLoad || curLoad.generation !== ctx.generation || ctx.aborted || ctx.timedOut) return;
      xhr.dispatchEvent(createXhrProgressEvent("load", text.length, text.length));
      const curEnd = xhrStateMap.get(xhr);
      if (!curEnd || curEnd.generation !== ctx.generation || ctx.aborted || ctx.timedOut) return;
      xhr.dispatchEvent(createXhrProgressEvent("loadend", text.length, text.length));
    });
  }
  var MAX_RECENT_BRIDGE_IDS = 256;
  var nextWorkerContextId = 0;
  function attachWorkerMessageBridge(worker, { configStore, engine, logger, onCleanup = null }) {
    nextWorkerContextId += 1;
    const workerId = `w-${nextWorkerContextId}`;
    engine.registerWorkerContext?.(workerId, { epoch: engine.channelEpoch });
    const pendingRequests = /* @__PURE__ */ new Map();
    const recentCompletedIds = /* @__PURE__ */ new Set();
    let disposed = false;
    const markCompletedId = (id) => {
      if (recentCompletedIds.size >= MAX_RECENT_BRIDGE_IDS) {
        const oldest = recentCompletedIds.values().next().value;
        if (oldest !== void 0) recentCompletedIds.delete(oldest);
      }
      recentCompletedIds.add(id);
    };
    const finalizeRequest = (id, reqState, reason) => {
      if (!reqState || reqState.finalized) return false;
      reqState.finalized = true;
      pendingRequests.delete(id);
      markCompletedId(id);
      engine.adjustPendingWorkerRequests?.(-1);
      if (reason) {
        try {
          reqState.controller.abort(reason);
        } catch {
        }
      }
      return true;
    };
    const cleanupBridge = () => {
      if (disposed) return;
      disposed = true;
      if (pendingRequests.size > 0) {
        const abortErr = createAbortError("Worker terminated");
        for (const [id, reqState] of Array.from(pendingRequests.entries())) {
          finalizeRequest(id, reqState, abortErr);
        }
      }
      worker.removeEventListener?.("message", onMessage);
      engine.unregisterWorkerContext?.(workerId);
      onCleanup?.();
    };
    if (typeof worker.terminate === "function") {
      const prevTerminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        cleanupBridge();
        return prevTerminate();
      };
    }
    const onMessage = async (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === WORKER_READY_TYPE) {
        event.stopImmediatePropagation?.();
        return;
      }
      if (data.type === WORKER_CANCEL_TYPE) {
        event.stopImmediatePropagation?.();
        const reqState2 = pendingRequests.get(data.id);
        if (reqState2) {
          finalizeRequest(data.id, reqState2, createAbortError("Worker bridge request cancelled"));
        }
        return;
      }
      if (data.type !== WORKER_MSG_TYPE || disposed) return;
      event.stopImmediatePropagation();
      if (data.id === void 0 || pendingRequests.has(data.id) || recentCompletedIds.has(data.id)) {
        return;
      }
      const reqState = {
        controller: new AbortController(),
        finalized: false,
        requestEpoch: engine.channelEpoch
      };
      pendingRequests.set(data.id, reqState);
      engine.adjustPendingWorkerRequests?.(1);
      engine.beginWorkerRequest?.(workerId);
      engine.recordPlayerRequestIntercepted?.();
      let resultText = data.text;
      try {
        if (data.kind === "master-proxy") {
          engine.recordHookEvent?.("masterProxyMessages");
          engine.recordHookEvent?.("masterWorker");
          engine.markWorkerMaster?.(workerId, extractChannelFromUrl(data.url));
          resultText = await (engine.tryAcquireCleanMaster?.(data.url, { signal: reqState.controller.signal, workerId }) ?? engine.tryFetchMasterViaProxy(data.url, { signal: reqState.controller.signal }));
        } else if (data.kind === "master") {
          engine.markWorkerMaster?.(workerId, extractChannelFromUrl(data.url));
          resultText = engine.processMasterPlaylist(data.url, data.text, {
            signal: reqState.controller.signal,
            workerId
          });
        } else if (data.kind === "media") {
          engine.recordHookEvent?.("mediaWorker");
          engine.markWorkerMedia?.(workerId);
          const result = await engine.processMediaPlaylist(data.url, data.text, {
            signal: reqState.controller.signal,
            workerId
          });
          resultText = reqState.requestEpoch === engine.channelEpoch ? result : data.text;
        }
      } catch (err) {
        if (!disposed && !reqState.finalized && !reqState.controller.signal.aborted && err?.name !== "AbortError") {
          logger.warn("Hooks", `Worker playlist processing error: ${err.message}`);
          const cfg = configStore.get();
          if (cfg.enabled && data.kind === "media" && hasAdMarkers(data.text)) {
            resultText = rewriteMediaPlaylist(data.text, { strictMode: cfg.strictMode }).manifest;
          }
        }
      } finally {
        engine.endWorkerRequest?.(workerId);
        finalizeRequest(data.id, reqState, null);
      }
      if (disposed || reqState.controller.signal.aborted || data.kind === "media" && reqState.requestEpoch !== engine.channelEpoch) {
        return;
      }
      try {
        worker.postMessage({
          type: WORKER_RES_TYPE,
          id: data.id,
          text: resultText
        });
        if (data.kind === "master-proxy" && typeof resultText === "string") {
          engine.recordHookEvent?.("workerMasterDelivered");
        } else if (data.kind === "media" && typeof resultText === "string" && resultText !== data.text) {
          engine.recordHookEvent?.("workerMediaDelivered");
        }
      } catch {
        engine.recordHookEvent?.("workerPostErrors");
      }
    };
    worker.addEventListener("message", onMessage);
    return cleanupBridge;
  }
  function sanitizePlaylistResponseHeaders(headers) {
    if (typeof Headers !== "function") return headers;
    const out = new Headers(headers || void 0);
    out.delete("content-length");
    out.delete("content-encoding");
    out.delete("transfer-encoding");
    if (!out.has("content-type")) {
      out.set("content-type", "application/vnd.apple.mpegurl");
    }
    return out;
  }
  function installHooks({ pageWindow, configStore, engine, logger, now = Date.now, workerRuntimeRetryMs = 3e4 }) {
    const originalFetch = pageWindow.fetch;
    const nativeFetch = originalFetch.bind(pageWindow);
    const NativeWorker = pageWindow.Worker;
    const env = detectEnvironment();
    const firefoxMode = env.isFirefox;
    const cleanups = [];
    const workerBridgeCleanups = /* @__PURE__ */ new Set();
    const workerOwnedCleanups = /* @__PURE__ */ new Set();
    const attachOwnedWorkerBridge = (worker) => {
      let cleanup;
      cleanup = attachWorkerMessageBridge(worker, {
        configStore,
        engine,
        logger,
        onCleanup: () => workerBridgeCleanups.delete(cleanup)
      });
      if (cleanup) workerBridgeCleanups.add(cleanup);
      return cleanup;
    };
    let installedWorker = null;
    let installedFetch = null;
    const hookedFetch = async function hookedFetch2(input, init) {
      const cfg = configStore.get();
      if (!cfg.enabled) {
        return nativeFetch(input, init);
      }
      const url = resolveFetchUrl(input, pageWindow?.location?.href);
      const method = getRequestMethod(input, init);
      const effectiveSignal = resolveEffectiveSignal(input, init);
      if (cfg.strictMode && isAdTrackingUrl(url)) {
        throwIfAborted(effectiveSignal);
        engine.recordPlayerRequestIntercepted?.();
        logger.debug("Hooks", `Blocked ad tracking request: ${formatSafeTrackingTarget(url)} (reason=ad-tracking-domain)`);
        return new Response(null, { status: 204 });
      }
      if (method !== "GET") {
        return nativeFetch(input, init);
      }
      if (isUsherMasterUrl(url)) {
        throwIfAborted(effectiveSignal);
        engine.recordPlayerRequestIntercepted?.();
        engine.recordHookEvent?.("masterFetch");
        const cleanMaster = await (engine.tryAcquireCleanMaster?.(url, { signal: effectiveSignal }) ?? engine.tryFetchMasterViaProxy(url, { signal: effectiveSignal }));
        throwIfAborted(effectiveSignal);
        if (cleanMaster !== null) {
          return new Response(cleanMaster, {
            status: 200,
            headers: { "Content-Type": "application/vnd.apple.mpegurl" }
          });
        }
        const response2 = await nativeFetch(input, init);
        throwIfAborted(effectiveSignal);
        if (!response2.ok) return response2;
        const effectiveUrl = response2.url ? resolveFetchUrl(response2.url, pageWindow?.location?.href) : url;
        const text = await response2.text();
        throwIfAborted(effectiveSignal);
        const processed = engine.processMasterPlaylist(effectiveUrl || url, text, { signal: effectiveSignal });
        throwIfAborted(effectiveSignal);
        return new Response(processed, {
          status: response2.status,
          statusText: response2.statusText,
          headers: sanitizePlaylistResponseHeaders(response2.headers)
        });
      }
      if (isMediaPlaylistUrl(url)) {
        throwIfAborted(effectiveSignal);
        const requestEpoch = engine.channelEpoch;
        engine.recordPlayerRequestIntercepted?.();
        engine.recordHookEvent?.("mediaFetch");
        const response2 = await nativeFetch(input, init);
        throwIfAborted(effectiveSignal);
        if (!response2.ok) return response2;
        const effectiveUrl = response2.url ? resolveFetchUrl(response2.url, pageWindow?.location?.href) : url;
        const text = await response2.text();
        throwIfAborted(effectiveSignal);
        if (requestEpoch !== void 0 && requestEpoch !== engine.channelEpoch) {
          return new Response(text, {
            status: response2.status,
            statusText: response2.statusText,
            headers: sanitizePlaylistResponseHeaders(response2.headers)
          });
        }
        let processed;
        if (isUsherMasterUrl(effectiveUrl)) {
          engine.recordHookEvent?.("redirectedMaster");
          const cleanMaster = await (engine.tryAcquireCleanMaster?.(effectiveUrl, { signal: effectiveSignal }) ?? engine.tryFetchMasterViaProxy(effectiveUrl, { signal: effectiveSignal }));
          throwIfAborted(effectiveSignal);
          if (cleanMaster !== null) {
            return new Response(cleanMaster, {
              status: 200,
              headers: { "Content-Type": "application/vnd.apple.mpegurl" }
            });
          }
          processed = engine.processMasterPlaylist(effectiveUrl, text, { signal: effectiveSignal });
        } else {
          processed = await engine.processMediaPlaylist(effectiveUrl || url, text, {
            signal: effectiveSignal
          });
          if (requestEpoch !== void 0 && requestEpoch !== engine.channelEpoch) {
            return new Response(text, {
              status: response2.status,
              statusText: response2.statusText,
              headers: sanitizePlaylistResponseHeaders(response2.headers)
            });
          }
        }
        throwIfAborted(effectiveSignal);
        return new Response(processed, {
          status: response2.status,
          statusText: response2.statusText,
          headers: sanitizePlaylistResponseHeaders(response2.headers)
        });
      }
      const response = await nativeFetch(input, init);
      if (response?.ok && response.url && isUsherMasterUrl(response.url)) {
        throwIfAborted(effectiveSignal);
        engine.recordPlayerRequestIntercepted?.();
        engine.recordHookEvent?.("redirectedMaster");
        const cleanMaster = await (engine.tryAcquireCleanMaster?.(response.url, { signal: effectiveSignal }) ?? engine.tryFetchMasterViaProxy(response.url, { signal: effectiveSignal }));
        throwIfAborted(effectiveSignal);
        if (cleanMaster !== null) {
          return new Response(cleanMaster, {
            status: 200,
            headers: { "Content-Type": "application/vnd.apple.mpegurl" }
          });
        }
        const text = await response.text();
        throwIfAborted(effectiveSignal);
        const processed = engine.processMasterPlaylist(response.url, text, { signal: effectiveSignal });
        throwIfAborted(effectiveSignal);
        return new Response(processed, {
          status: response.status,
          statusText: response.statusText,
          headers: sanitizePlaylistResponseHeaders(response.headers)
        });
      }
      return response;
    };
    try {
      if (firefoxMode) {
        cleanups.push(installMainThreadFallbackHooks({
          pageWindow,
          hookedFetch,
          installXhr: () => cleanups.push(installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger })),
          logger
        }));
      } else {
        pageWindow.fetch = hookedFetch;
        cleanups.push(installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger }));
      }
      installedFetch = pageWindow.fetch;
      if (typeof NativeWorker === "function") {
        if (firefoxMode) {
          const blobTracker = env.hasXrayWrappers ? createBlobSourceTracker(pageWindow) : null;
          const hookedWorker = createFirefoxSafeWorkerProxy(
            NativeWorker,
            (urlString, _workerOpts, inlineSource) => {
              const absoluteUrl = new URL(urlString, pageWindow.location.href).href;
              return {
                bootstrapCode: buildWorkerBootstrap(absoluteUrl, inlineSource),
                onWorkerCreated: (worker) => attachOwnedWorkerBridge(worker)
              };
            },
            logger,
            {
              pageWindow,
              env,
              blobTracker,
              now,
              runtimeRetryMs: workerRuntimeRetryMs,
              onModeChange: (mode) => engine.setInterceptionMode?.(mode)
            }
          );
          pageWindow.Worker = hookedWorker;
          installedWorker = hookedWorker;
        } else {
          let standardFailures = 0;
          let standardCircuitOpen = false;
          let reportedRestricted = false;
          const standardRuntimeCircuit = createWorkerRuntimeCircuit({ now, cooldownMs: workerRuntimeRetryMs });
          const recordStandardFailure = () => {
            standardFailures += 1;
            if (standardFailures >= 2) {
              standardCircuitOpen = true;
              if (!reportedRestricted) {
                reportedRestricted = true;
                engine.setInterceptionMode?.("restricted-main-thread-only");
              }
            }
          };
          const HookedWorker = function HookedWorker2(scriptURL, options) {
            const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
            const runtimeScope = getWorkerRuntimeScope(pageWindow);
            if (options?.type === "module" || standardCircuitOpen || standardRuntimeCircuit.shouldPassThrough(urlString, runtimeScope)) {
              return new NativeWorker(scriptURL, options);
            }
            let worker;
            let managedBlob = null;
            let bootstrapReady = false;
            let countedFailure = false;
            let cleanedUp = false;
            const cleanupBlob = () => {
              if (cleanedUp) return;
              cleanedUp = true;
              managedBlob?.cleanup();
              if (worker) {
                worker.removeEventListener?.("message", onReadyMsg);
              }
            };
            let workerCleanedUp = false;
            const cleanupWorker = () => {
              if (workerCleanedUp) return;
              workerCleanedUp = true;
              cleanupBlob();
              worker?.removeEventListener?.("error", onError);
              workerOwnedCleanups.delete(cleanupWorker);
            };
            const onReadyMsg = (event) => {
              if (event?.data?.type !== WORKER_READY_TYPE) return;
              bootstrapReady = true;
              standardRuntimeCircuit.markReady(urlString, runtimeScope);
              cleanupBlob();
              if (!standardCircuitOpen && standardRuntimeCircuit.getStatus().sourceCount === 0 && reportedRestricted) {
                reportedRestricted = false;
                engine.setInterceptionMode?.("worker-and-main");
              }
            };
            const onError = (event) => {
              if (!bootstrapReady) {
                standardRuntimeCircuit.markFatal(urlString, runtimeScope);
                if (!reportedRestricted) {
                  reportedRestricted = true;
                  engine.setInterceptionMode?.("restricted-main-thread-only");
                }
                cleanupBlob();
                if (!countedFailure) {
                  countedFailure = true;
                  recordStandardFailure();
                }
                const scheme = urlString.startsWith("blob:") ? "blob:" : urlString.startsWith("data:") ? "data:" : "url";
                logger.warn("Hooks", `Wrapped Worker bootstrap failed before ready (${scheme}); isolating source for native passthrough`, {
                  message: String(event?.message || event?.error?.message || "bootstrap-error").slice(0, 160)
                });
                try {
                  worker?.terminate?.();
                } catch {
                }
              } else if (isFatalMediaWorkerError(event)) {
                standardRuntimeCircuit.markFatal(urlString, runtimeScope);
                if (!reportedRestricted) {
                  reportedRestricted = true;
                  engine.setInterceptionMode?.("restricted-main-thread-only");
                }
                logger.warn("Hooks", "Fatal media Worker runtime error detected; this page/source is temporarily isolated");
              }
            };
            try {
              const PageBlob = pageWindow?.Blob ?? Blob;
              const PageURL = pageWindow?.URL ?? URL;
              const absoluteUrl = new URL(urlString, pageWindow.location.href).href;
              const blob = new PageBlob([buildWorkerBootstrap(absoluteUrl)], {
                type: "application/javascript"
              });
              managedBlob = createManagedBlobUrl(blob, { URLRef: PageURL, delayMs: 5e3 });
              worker = new NativeWorker(managedBlob.url, options);
              worker.addEventListener("error", onError);
              worker.addEventListener("message", onReadyMsg);
              workerOwnedCleanups.add(cleanupWorker);
              if (typeof worker.terminate === "function") {
                const nativeTerminate = worker.terminate.bind(worker);
                worker.terminate = () => {
                  cleanupWorker();
                  return nativeTerminate();
                };
              }
              attachOwnedWorkerBridge(worker);
            } catch (err) {
              standardRuntimeCircuit.markFatal(urlString, runtimeScope);
              cleanupBlob();
              if (worker) {
                worker.removeEventListener?.("error", onError);
              }
              if (!countedFailure) {
                countedFailure = true;
                recordStandardFailure();
              }
              try {
                worker?.terminate?.();
              } catch {
              }
              logger.warn("Hooks", `Worker wrap failed, falling back to native Worker: ${err.message}`);
              return new NativeWorker(scriptURL, options);
            }
            return worker;
          };
          pageWindow.Worker = HookedWorker;
          installedWorker = HookedWorker;
          try {
            pageWindow.Worker.prototype = NativeWorker.prototype;
          } catch {
          }
        }
      }
    } catch (error) {
      for (const cleanup of cleanups.reverse()) {
        try {
          cleanup?.();
        } catch (cleanupError) {
          logger.warn("Hooks", `Partial hook cleanup failed: ${cleanupError?.message || cleanupError}`);
        }
      }
      if (pageWindow.fetch === installedFetch || pageWindow.fetch === hookedFetch) pageWindow.fetch = originalFetch;
      if (installedWorker && pageWindow.Worker === installedWorker) pageWindow.Worker = NativeWorker;
      throw error;
    }
    logger.info(
      "Hooks",
      `Installed fetch, XHR, and Worker hooks (env=${env.browserFamily}, xray=${env.hasXrayWrappers}, exportFn=${env.hasExportFunction}, cloneInto=${env.hasCloneInto}, strategy=${env.workerStrategy})`
    );
    const activeFetch = pageWindow.fetch;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const cleanup of [...workerBridgeCleanups]) {
        try {
          cleanup();
        } catch (error) {
          logger.warn("Hooks", `Worker bridge cleanup failed: ${error?.message || error}`);
        }
      }
      workerBridgeCleanups.clear();
      for (const cleanup of [...workerOwnedCleanups]) {
        try {
          cleanup();
        } catch (error) {
          logger.warn("Hooks", `Worker lifecycle cleanup failed: ${error?.message || error}`);
        }
      }
      workerOwnedCleanups.clear();
      for (const cleanup of cleanups.reverse()) {
        try {
          cleanup?.();
        } catch (error) {
          logger.warn("Hooks", `Hook cleanup failed: ${error?.message || error}`);
        }
      }
      if (pageWindow.fetch === activeFetch) pageWindow.fetch = originalFetch;
      if (installedWorker && pageWindow.Worker === installedWorker) pageWindow.Worker = NativeWorker;
    };
  }

  // src/ui/styles.js
  var PAGE_COSMETIC_STYLES = `
  [data-ta-cosmetic-hidden="__COSMETIC_MARKER_VALUE__"]:not(video):not(#twitch-adblock-ui-host) {
    display: none !important;
    pointer-events: none !important;
    cursor: default !important;
  }
  [data-ta-pbp-collapsed="1"]:not(#twitch-adblock-ui-host) {
    display: none !important;
    pointer-events: none !important;
    visibility: hidden !important;
  }
`;
  var LIQUID_GLASS_STYLES = `
  :host {
    all: initial;
    position: fixed;
    z-index: 2147483647;

    /* Design Tokens \u2014 PlugPlayStudio Liquid Glass 2.0 */
    --ta-font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Segoe UI Variable", system-ui, sans-serif;
    --ta-radius-pill: 999px;
    --ta-radius-sheet: 22px;
    --ta-radius-card: 14px;
    --ta-radius-control: 10px;
    --ta-glass-surface: linear-gradient(
      160deg,
      rgba(30, 34, 44, 0.88) 0%,
      rgba(20, 23, 31, 0.91) 52%,
      rgba(15, 17, 24, 0.94) 100%
    );
    --ta-glass-pill: linear-gradient(
      155deg,
      rgba(36, 41, 52, 0.90) 0%,
      rgba(20, 23, 31, 0.93) 100%
    );
    --ta-glass-solid: rgba(21, 24, 31, 0.96);
    --ta-card-bg: rgba(255, 255, 255, 0.048);
    --ta-card-border: rgba(255, 255, 255, 0.085);
    --ta-hairline: rgba(255, 255, 255, 0.075);
    --ta-rim-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 rgba(0, 0, 0, 0.3);
    --ta-shadow-sheet: 0 24px 64px rgba(0, 0, 0, 0.52), 0 4px 16px rgba(0, 0, 0, 0.28);
    --ta-shadow-pill: 0 10px 28px rgba(0, 0, 0, 0.4), 0 2px 6px rgba(0, 0, 0, 0.22);

    --ta-text-primary: rgba(248, 249, 252, 0.96);
    --ta-text-secondary: rgba(216, 221, 232, 0.72);
    --ta-text-muted: rgba(176, 183, 198, 0.56);

    --ta-ok: #30d158;
    --ta-warn: #ffd60a;
    --ta-danger: #ff453a;

    /* Dynamic Personalization Tokens (overridden strictly on :host) */
    --ta-accent: #0a84ff;
    --ta-accent-rgb: 10, 132, 255;
    --ta-accent-soft: rgba(10, 132, 255, 0.18);
    --ta-accent-border: rgba(10, 132, 255, 0.48);
    --ta-accent-glow: rgba(10, 132, 255, 0.34);
    --ta-accent-ring: rgba(10, 132, 255, 0.42);
    --ta-on-accent: #ffffff;

    --ta-blur: blur(22px) saturate(165%);
    --ta-ease-spring: cubic-bezier(0.22, 0.9, 0.3, 1.06);
    --ta-ease-smooth: cubic-bezier(0.32, 0.72, 0, 1);

    font-family: var(--ta-font);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    color: var(--ta-text-primary);
    font-size: 13px;
    line-height: 1.38;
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
    gap: 10px;
    pointer-events: none;
  }

  /* Floating Liquid Glass Pill Trigger */
  .ta-pill {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 11px 0 12px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.18);
    background: var(--ta-glass-pill);
    backdrop-filter: var(--ta-blur);
    -webkit-backdrop-filter: var(--ta-blur);
    box-shadow: var(--ta-rim-highlight), var(--ta-shadow-pill);
    color: var(--ta-text-primary);
    cursor: pointer;
    user-select: none;
    touch-action: none;
    font-family: var(--ta-font);
    transition:
      transform 0.28s var(--ta-ease-spring),
      border-color 0.2s var(--ta-ease-smooth),
      box-shadow 0.22s var(--ta-ease-smooth);
  }

  .ta-pill:hover {
    border-color: rgba(255, 255, 255, 0.28);
    transform: translateY(-1px);
  }

  .ta-pill:active {
    transform: scale(0.97);
  }

  .ta-pill:focus-visible {
    outline: none;
    box-shadow: var(--ta-rim-highlight), 0 0 0 3px var(--ta-accent-ring), var(--ta-shadow-pill);
  }

  .ta-pill-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--ta-radius-pill);
    background: var(--ta-ok);
    box-shadow: 0 0 7px rgba(48, 209, 88, 0.65);
    flex-shrink: 0;
    transition: background 0.2s ease, box-shadow 0.2s ease;
  }

  .ta-pill-dot[data-state="ad"],
  .ta-pill-dot[data-state="fallback"] {
    background: var(--ta-warn);
    box-shadow: 0 0 7px rgba(255, 214, 10, 0.6);
  }

  .ta-pill-dot[data-state="disabled"] {
    background: rgba(142, 142, 147, 0.72);
    box-shadow: none;
  }

  .ta-pill-icon {
    color: var(--ta-accent);
    flex-shrink: 0;
    transition: color 0.18s ease;
  }

  .ta-pill-label {
    font-weight: 600;
    font-size: 12.5px;
    letter-spacing: -0.01em;
  }

  .ta-pill-count {
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    font-weight: 650;
    min-width: 20px;
    text-align: center;
    padding: 2px 6px;
    border-radius: var(--ta-radius-pill);
    background: var(--ta-accent-soft);
    border: 1px solid var(--ta-accent-border);
    color: var(--ta-text-primary);
  }

  /* Control Center Sheet */
  .ta-panel {
    pointer-events: auto;
    width: 372px;
    max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
    max-height: calc(100svh - 84px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    max-height: calc(100dvh - 84px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    display: flex;
    flex-direction: column;
    border-radius: var(--ta-radius-sheet);
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: var(--ta-glass-surface);
    backdrop-filter: var(--ta-blur);
    -webkit-backdrop-filter: var(--ta-blur);
    box-shadow: var(--ta-rim-highlight), var(--ta-shadow-sheet);
    overflow: hidden;
    transform-origin: bottom right;
    opacity: 0;
    transform: translateY(12px) scale(0.95);
    visibility: hidden;
    pointer-events: none;
    transition:
      opacity 0.22s var(--ta-ease-smooth),
      transform 0.3s var(--ta-ease-spring),
      visibility 0.22s linear;
  }

  .ta-panel.is-open {
    opacity: 1;
    transform: translateY(0) scale(1);
    visibility: visible;
    pointer-events: auto;
  }

  /* Sheet Header */
  .ta-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 16px 12px;
    border-bottom: 1px solid var(--ta-hairline);
    flex-shrink: 0;
  }

  .ta-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .ta-brand-mark {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: var(--ta-accent-soft);
    border: 1px solid var(--ta-accent-border);
    color: var(--ta-accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2);
  }

  .ta-title-group {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .ta-title-line {
    display: flex;
    align-items: center;
    gap: 7px;
  }

  .ta-title {
    font-size: 14.5px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: var(--ta-text-primary);
  }

  .ta-subtitle {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 3px;
    font-size: 10.5px;
    font-weight: 500;
    color: var(--ta-text-muted);
    letter-spacing: 0.01em;
  }

  .ta-support-link {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: inherit;
    text-decoration: none;
    border-radius: 4px;
    padding: 0 2px;
  }

  .ta-support-link:hover {
    color: var(--ta-accent, #ffffff);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .ta-support-link:focus-visible {
    outline: 2px solid var(--ta-accent, #8b5cf6);
    outline-offset: 1px;
    color: var(--ta-text, #ffffff);
  }

  .ta-support-icon {
    flex: 0 0 auto;
    opacity: 0.85;
  }

  .ta-version-pill {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: var(--ta-radius-pill);
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: var(--ta-text-secondary);
    font-variant-numeric: tabular-nums;
  }

  .ta-close-btn {
    width: 28px;
    height: 28px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.06);
    color: var(--ta-text-secondary);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, color 0.15s ease, transform 0.14s ease;
  }

  .ta-close-btn:hover {
    background: rgba(255, 255, 255, 0.14);
    color: var(--ta-text-primary);
  }

  .ta-close-btn:active {
    transform: scale(0.93);
  }

  .ta-close-btn:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  /* Scrollable Body \u2014 clean tonal cards (no stacked blur / glass-on-glass) */
  .ta-scroll {
    padding: 12px 14px 14px;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 11px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
  }

  .ta-scroll::-webkit-scrollbar {
    width: 5px;
  }

  .ta-scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18);
    border-radius: var(--ta-radius-pill);
  }

  .ta-card {
    flex-shrink: 0;
    background: var(--ta-card-bg);
    border: 1px solid var(--ta-card-border);
    border-radius: var(--ta-radius-card);
    overflow: hidden;
  }

  .ta-section-label {
    flex-shrink: 0;
    font-size: 10.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.055em;
    color: var(--ta-text-muted);
    padding: 0 5px;
    margin-bottom: -6px;
  }

  .ta-extension-slot[hidden] {
    display: none;
  }

  /* Telemetry Grid */
  .ta-telemetry {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1px;
    background: var(--ta-hairline);
  }

  .ta-metric {
    padding: 10px 12px;
    background: rgba(14, 17, 23, 0.34);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .ta-metric-label {
    font-size: 10.5px;
    color: var(--ta-text-muted);
  }

  .ta-metric-value {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ta-text-primary);
    font-variant-numeric: tabular-nums;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ta-badge-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--ta-radius-pill);
    background: var(--ta-ok);
    flex-shrink: 0;
  }

  .ta-badge-dot[data-tone="warn"] {
    background: var(--ta-warn);
  }

  .ta-badge-dot[data-tone="muted"] {
    background: rgba(142, 142, 147, 0.72);
  }

  .ta-badge-dot[data-tone="accent"] {
    background: var(--ta-accent);
  }

  /* Setting Rows */
  .ta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 13px;
    position: relative;
  }

  .ta-row + .ta-row,
  .ta-row + .ta-cp-container,
  .ta-cp-container + .ta-row {
    border-top: 1px solid var(--ta-hairline);
  }

  .ta-row.is-disabled,
  .ta-field-row.is-disabled {
    opacity: 0.5;
  }

  .ta-row-text {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .ta-row-title {
    font-size: 13px;
    font-weight: 500;
    color: var(--ta-text-primary);
    cursor: pointer;
  }

  .ta-row-sub {
    font-size: 11px;
    color: var(--ta-text-muted);
    line-height: 1.3;
  }

  /* Apple-style Toggle Switch */
  .ta-switch {
    position: relative;
    display: inline-block;
    width: 46px;
    height: 28px;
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
    border-radius: var(--ta-radius-pill);
    background: rgba(120, 124, 134, 0.36);
    border: 1px solid rgba(255, 255, 255, 0.12);
    cursor: pointer;
    transition: background 0.22s var(--ta-ease-smooth), border-color 0.22s var(--ta-ease-smooth);
  }

  .ta-switch-thumb {
    position: absolute;
    top: 1px;
    left: 1px;
    width: 24px;
    height: 24px;
    border-radius: var(--ta-radius-pill);
    background: #ffffff;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.32), 0 1px 1px rgba(0, 0, 0, 0.18);
    transition: transform 0.26s var(--ta-ease-spring);
    pointer-events: none;
  }

  .ta-switch input:checked + .ta-switch-track {
    background: var(--ta-accent);
    border-color: var(--ta-accent-border);
  }

  .ta-switch input:checked + .ta-switch-track .ta-switch-thumb {
    transform: translateX(18px);
  }

  .ta-switch input:focus-visible + .ta-switch-track {
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-switch input:disabled + .ta-switch-track {
    cursor: not-allowed;
  }

  /* Form Fields */
  .ta-field-row {
    padding: 10px 13px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .ta-field-row + .ta-field-row,
  .ta-row + .ta-field-row {
    border-top: 1px solid var(--ta-hairline);
  }

  .ta-field-label {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--ta-text-secondary);
  }

  .ta-input-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }

  .ta-input {
    width: 100%;
    height: 33px;
    padding: 0 10px;
    border-radius: var(--ta-radius-control);
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(0, 0, 0, 0.28);
    color: var(--ta-text-primary);
    font-family: inherit;
    font-size: 12px;
    outline: none;
    transition: border-color 0.16s ease, box-shadow 0.16s ease, background 0.16s ease;
  }

  .ta-input.has-action {
    padding-right: 34px;
  }

  .ta-input::placeholder {
    color: rgba(176, 183, 198, 0.42);
  }

  .ta-input:hover:not(:disabled):not(:focus) {
    border-color: rgba(255, 255, 255, 0.18);
  }

  .ta-input:focus {
    border-color: var(--ta-accent);
    background: rgba(0, 0, 0, 0.4);
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-input.is-invalid {
    border-color: var(--ta-danger);
    box-shadow: 0 0 0 2px rgba(255, 69, 58, 0.28);
  }

  .ta-input:disabled {
    cursor: not-allowed;
  }

  .ta-input-action {
    position: absolute;
    right: 5px;
    width: 24px;
    height: 24px;
    border: none;
    background: transparent;
    color: var(--ta-text-muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    border-radius: 6px;
    transition: color 0.15s ease, background 0.15s ease;
  }

  .ta-input-action:hover {
    color: var(--ta-text-primary);
    background: rgba(255, 255, 255, 0.08);
  }

  .ta-input-action:focus-visible {
    outline: none;
    box-shadow: 0 0 0 2px var(--ta-accent-ring);
  }

  /* Accent Color Trigger & Drawer (closed by default) */
  .ta-accent-trigger {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 30px;
    padding: 0 9px 0 6px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: var(--ta-text-primary);
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, border-color 0.15s ease;
  }

  .ta-accent-trigger:hover {
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.22);
  }

  .ta-accent-trigger:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-accent-swatch {
    width: 16px;
    height: 16px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.3);
    flex-shrink: 0;
  }

  .ta-accent-chevron {
    color: var(--ta-text-muted);
    transition: transform 0.2s var(--ta-ease-smooth);
  }

  .ta-cp-container.is-open .ta-accent-chevron {
    transform: rotate(180deg);
  }

  .ta-cp-drawer {
    padding: 10px 13px 12px;
    border-top: 1px solid var(--ta-hairline);
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: rgba(10, 12, 18, 0.3);
  }

  .ta-cp-drawer[hidden] {
    display: none;
  }

  .ta-cp-sv {
    position: relative;
    width: 100%;
    height: 116px;
    border-radius: 10px;
    overflow: hidden;
    cursor: crosshair;
    border: 1px solid rgba(255, 255, 255, 0.14);
    touch-action: none;
  }

  .ta-cp-sv:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-cp-sv-white {
    position: absolute;
    inset: 0;
    background: linear-gradient(to right, #ffffff, rgba(255, 255, 255, 0));
  }

  .ta-cp-sv-black {
    position: absolute;
    inset: 0;
    background: linear-gradient(to top, #000000, rgba(0, 0, 0, 0));
  }

  .ta-cp-sv-thumb {
    position: absolute;
    width: 14px;
    height: 14px;
    border-radius: var(--ta-radius-pill);
    border: 2px solid #ffffff;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.65);
    transform: translate(-50%, -50%);
    pointer-events: none;
  }

  .ta-cp-hue-row,
  .ta-cp-rgb-row,
  .ta-cp-hex-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .ta-cp-mini-label,
  .ta-cp-rgb-label {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--ta-text-muted);
    width: 28px;
    flex-shrink: 0;
  }

  .ta-cp-rgb-label {
    width: 14px;
  }

  .ta-cp-rgb-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .ta-cp-slider {
    -webkit-appearance: none;
    appearance: none;
    flex: 1;
    height: 8px;
    border-radius: var(--ta-radius-pill);
    outline: none;
    cursor: pointer;
    background: rgba(255, 255, 255, 0.14);
  }

  .ta-cp-hue {
    background: linear-gradient(
      to right,
      #ff0000 0%,
      #ffff00 17%,
      #00ff00 33%,
      #00ffff 50%,
      #0000ff 67%,
      #ff00ff 83%,
      #ff0000 100%
    );
  }

  .ta-cp-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 14px;
    height: 14px;
    border-radius: var(--ta-radius-pill);
    background: #ffffff;
    border: 1px solid rgba(0, 0, 0, 0.28);
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  }

  .ta-cp-slider::-moz-range-thumb {
    width: 14px;
    height: 14px;
    border-radius: var(--ta-radius-pill);
    background: #ffffff;
    border: 1px solid rgba(0, 0, 0, 0.28);
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  }

  .ta-cp-slider:focus-visible {
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-cp-num {
    width: 48px;
    height: 26px;
    padding: 0 5px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(0, 0, 0, 0.3);
    color: var(--ta-text-primary);
    font-family: inherit;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    text-align: center;
    outline: none;
  }

  .ta-cp-num:focus {
    border-color: var(--ta-accent);
    box-shadow: 0 0 0 2px var(--ta-accent-ring);
  }

  .ta-cp-hex-input {
    height: 29px;
    font-variant-numeric: tabular-nums;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .ta-cp-preview-chip {
    height: 29px;
    padding: 0 10px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 600;
    color: var(--ta-on-accent);
    border: 1px solid rgba(255, 255, 255, 0.22);
    flex-shrink: 0;
  }

  .ta-cp-presets {
    display: flex;
    align-items: center;
    gap: 8px;
    justify-content: space-between;
  }

  .ta-cp-preset {
    width: 28px;
    height: 28px;
    padding: 3px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: transform 0.14s ease, border-color 0.14s ease;
  }

  .ta-cp-preset:hover {
    transform: scale(1.08);
    border-color: rgba(255, 255, 255, 0.28);
  }

  .ta-cp-preset.is-active {
    border-color: var(--ta-text-primary);
    box-shadow: 0 0 0 2px var(--ta-accent-ring);
  }

  .ta-cp-preset:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-cp-preset-dot {
    width: 100%;
    height: 100%;
    border-radius: var(--ta-radius-pill);
  }

  .ta-cp-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }

  .ta-cp-reset-btn {
    grid-column: 1 / -1;
    height: 30px;
    font-size: 11.5px;
  }

  /* Quality Pill Selector */
  .ta-quality-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .ta-quality-pill {
    height: 30px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.05);
    color: var(--ta-text-secondary);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: background 0.15s ease, border-color 0.15s ease, transform 0.12s ease, color 0.15s ease;
  }

  .ta-quality-pill:hover {
    background: rgba(255, 255, 255, 0.11);
    color: var(--ta-text-primary);
  }

  .ta-quality-pill:active {
    transform: scale(0.96);
  }

  .ta-quality-pill:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-quality-pill.is-active {
    background: var(--ta-accent);
    border-color: var(--ta-accent-border);
    color: var(--ta-on-accent);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25), 0 4px 12px var(--ta-accent-glow);
  }

  /* Action Buttons */
  .ta-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    padding: 10px 13px;
    border-top: 1px solid var(--ta-hairline);
  }

  .ta-btn {
    height: 34px;
    border-radius: var(--ta-radius-control);
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.07);
    color: var(--ta-text-primary);
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.12s ease, border-color 0.15s ease;
  }

  .ta-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.13);
    border-color: rgba(255, 255, 255, 0.2);
  }

  .ta-btn:active:not(:disabled) {
    transform: scale(0.97);
  }

  .ta-btn:focus-visible {
    outline: none;
    box-shadow: 0 0 0 3px var(--ta-accent-ring);
  }

  .ta-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .ta-btn-primary {
    background: var(--ta-accent);
    border-color: var(--ta-accent-border);
    color: var(--ta-on-accent);
  }

  .ta-btn-primary:hover:not(:disabled) {
    filter: brightness(1.08);
    background: var(--ta-accent);
  }

  .ta-btn.is-success {
    background: rgba(48, 209, 88, 0.22);
    border-color: rgba(48, 209, 88, 0.55);
    color: #74f293;
  }

  .ta-btn-destructive {
    grid-column: 1 / -1;
    background: rgba(255, 69, 58, 0.12);
    border-color: rgba(255, 69, 58, 0.28);
    color: #ff7a72;
  }

  .ta-btn-destructive:hover:not(:disabled) {
    background: rgba(255, 69, 58, 0.22);
  }

  /* Live Ad-Status Toast Banner */
  .ta-toast {
    position: fixed;
    top: 68px;
    left: 24px;
    transform: translateY(-10px) scale(0.95);
    pointer-events: none;
    user-select: none;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 36px;
    padding: 0 14px;
    border-radius: var(--ta-radius-pill);
    border: 1px solid rgba(255, 255, 255, 0.18);
    background: var(--ta-glass-pill);
    backdrop-filter: var(--ta-blur);
    -webkit-backdrop-filter: var(--ta-blur);
    box-shadow: var(--ta-rim-highlight), var(--ta-shadow-pill);
    color: var(--ta-text-primary);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: -0.01em;
    white-space: nowrap;
    opacity: 0;
    visibility: hidden;
    transition:
      opacity 0.22s var(--ta-ease-smooth),
      transform 0.3s var(--ta-ease-spring),
      visibility 0.22s linear;
  }

  .ta-toast.is-visible {
    opacity: 1;
    transform: translateY(0) scale(1);
    visibility: visible;
  }

  .ta-toast-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--ta-radius-pill);
    background: var(--ta-warn);
    box-shadow: 0 0 7px rgba(255, 214, 10, 0.68);
    flex-shrink: 0;
  }

  .ta-toast-dot[data-tone="clean"] {
    background: var(--ta-ok);
    box-shadow: 0 0 7px rgba(48, 209, 88, 0.68);
  }

  /* Performance Mode & Browser / Accessibility Fallbacks */
  :host([data-performance-mode="true"]) .ta-pill,
  :host([data-performance-mode="true"]) .ta-panel,
  :host([data-performance-mode="true"]) .ta-toast {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    background: var(--ta-glass-solid) !important;
  }

  @supports not (backdrop-filter: blur(1px)) {
    .ta-pill,
    .ta-panel,
    .ta-toast {
      background: var(--ta-glass-solid);
    }
  }

  @media (prefers-reduced-transparency: reduce) {
    .ta-pill,
    .ta-panel,
    .ta-toast {
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      background: var(--ta-glass-solid) !important;
    }
  }

  @media (prefers-contrast: more) {
    .ta-pill,
    .ta-panel,
    .ta-card,
    .ta-toast {
      border-color: rgba(255, 255, 255, 0.42);
    }
  }

  :host([data-reduced-motion="true"]) .ta-pill,
  :host([data-reduced-motion="true"]) .ta-panel,
  :host([data-reduced-motion="true"]) .ta-toast,
  :host([data-reduced-motion="true"]) .ta-switch-track,
  :host([data-reduced-motion="true"]) .ta-switch-thumb,
  :host([data-reduced-motion="true"]) .ta-btn,
  :host([data-reduced-motion="true"]) .ta-quality-pill,
  :host([data-reduced-motion="true"]) .ta-accent-chevron,
  :host([data-reduced-motion="true"]) .ta-cp-preset {
    transition: none !important;
  }

  @media (max-width: 1024px) {
    .ta-root {
      right: max(16px, env(safe-area-inset-right, 0px));
      bottom: max(16px, env(safe-area-inset-bottom, 0px));
    }
    .ta-panel {
      width: min(372px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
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
      border-radius: 18px;
    }
    .ta-header { padding: 13px 14px 10px; }
    .ta-close-btn { width: 32px; height: 32px; }
    .ta-scroll { padding: 10px 12px 12px; gap: 9px; }
    .ta-row { padding: 10px 12px; }
    .ta-quality-pill { height: 34px; }
    .ta-btn { height: 38px; }
    .ta-toast {
      max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 11.5px;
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
    .ta-quality-pill,
    .ta-accent-chevron,
    .ta-cp-preset {
      transition: none !important;
    }
  }
`;

  // src/core/cosmeticFilter.js
  var COSMETIC_STYLE_ID = "twitch-adblock-cosmetic-css";
  var HIDDEN_ATTR = "data-ta-cosmetic-hidden";
  var MAX_HIDDEN_ELEMENTS = 200;
  var MAX_PENDING_ROOTS = 256;
  var nextMarkerOwnerId = 0;
  var COSMETIC_AD_SELECTORS = [
    '[data-a-target*="display-ad"]',
    '[data-a-target*="companion-ad"]',
    '[data-a-target*="ad-banner"]',
    '[data-a-target*="ad-overlay"]',
    '[data-a-target*="ad-popup"]',
    '[data-a-target*="ad-countdown"]',
    '[data-a-target*="ad-label"]',
    '[data-a-target*="advertisement"]',
    '[data-a-target*="commercial-break"]',
    '[data-a-target*="turbo-upsell"]',
    '[data-a-target*="turbo-promo"]',
    '[data-a-target="turbo-ad-free-upsell"]',
    '[data-a-target="video-ad-learn-more"]',
    '[data-a-target*="ad-learn-more"]',
    '[data-test-selector*="ad-learn-more"]',
    '[data-a-target="ad-Visit-Advertiser-Link"]',
    '[data-a-target="video-ad-label"]',
    '[data-a-target="video-ad-countdown"]',
    '[data-a-target*="pbp-ad"]',
    '[data-test-selector*="pbp-ad"]',
    '[data-a-target*="turbo-banner"]',
    '[data-test-selector*="turbo-banner"]',
    '[data-test-selector="ad-slot-banner"]',
    '[data-a-target*="stream-display-ad"]',
    '[data-test-selector*="display-ad"]',
    '[data-test-selector*="companion-ad"]',
    '[data-test-selector="ad-banner-default-text"]',
    '[data-test-selector="sad-overlay"]',
    '[data-test-selector*="ad-overlay"]',
    '[data-test-selector*="ad-popup"]',
    '[data-test-selector*="ad-countdown"]',
    '[data-test-selector*="ad-label"]',
    '[data-test-selector*="advertisement"]',
    '[data-test-selector*="commercial-break"]',
    '[data-test-selector*="turbo-upsell"]',
    '[data-test-selector*="turbo-promo"]',
    '[data-test-selector*="video-ad-upsell"]',
    '[data-test-selector="sda-container"]',
    '[data-test-selector="stream-display-ad"]',
    '[data-a-target="stream-display-ad"]',
    '[data-a-target*="prime-offer-overlay"]',
    '[data-a-target*="prime-benefits-overlay"]',
    '[data-a-target*="emote-promo-banner"]',
    'video[data-a-target*="ad-video"]',
    ".stream-display-ad",
    ".display-ad-banner",
    ".side-nav-ad-slot",
    ".video-ad-upsell-banner",
    ".turbo-upsell-banner",
    ".turbo-promo-banner",
    'a[href*="/turbo"][data-a-target*="upsell"]',
    'a[href*="/products/turbo"][data-a-target]'
  ];
  var COMBINED_AD_SELECTOR = COSMETIC_AD_SELECTORS.join(", ");
  var STRUCTURAL_PROMO_CANDIDATE_SELECTORS = [
    '[data-test-selector="chat-private-callout-queue__callout-container"]',
    '[data-a-target*="callout"]',
    '[data-test-selector*="callout"]',
    '[data-a-target*="upsell"]',
    '[data-test-selector*="upsell"]',
    '[data-a-target*="banner"]',
    '[data-test-selector*="banner"]',
    '[data-a-target*="turbo"]',
    '[data-test-selector*="turbo"]',
    '[data-a-target*="promo"]',
    '[data-test-selector*="promo"]',
    '[data-a-target*="prime-offer"]',
    '[data-test-selector*="prime-offer"]',
    '[data-a-target*="emote-promo"]'
  ];
  var COMBINED_STRUCTURAL_PROMO_SELECTOR = STRUCTURAL_PROMO_CANDIDATE_SELECTORS.join(", ");
  var PBP_PLAYER_CONTAINER_SELECTOR = '[data-a-target*="pbp"], [data-test-selector*="pbp"], [data-a-target*="picture-by-picture"], [data-test-selector*="picture-by-picture"], .picture-by-picture-player';
  var PLAYER_CONTAINER_SELECTOR = `[data-a-target="video-player"], .video-player, ${PBP_PLAYER_CONTAINER_SELECTOR}`;
  var PLAYER_AD_COPY_CANDIDATE_SELECTOR = [
    '[data-a-target="video-player"] div',
    '[data-a-target="video-player"] span',
    '[data-a-target="video-player"] p',
    '[data-a-target="video-player"] button',
    '[data-a-target="video-player"] a',
    ".video-player div",
    ".video-player span",
    ".video-player p",
    ".video-player button",
    ".video-player a",
    ".picture-by-picture-player div",
    ".picture-by-picture-player span",
    ".picture-by-picture-player p",
    ".picture-by-picture-player button",
    ".picture-by-picture-player a",
    '[data-a-target*="pbp"] div',
    '[data-a-target*="pbp"] span',
    '[data-a-target*="pbp"] p',
    '[data-a-target*="pbp"] button',
    '[data-a-target*="pbp"] a',
    '[data-test-selector*="pbp"] div',
    '[data-test-selector*="pbp"] span',
    '[data-test-selector*="pbp"] p',
    '[data-test-selector*="pbp"] button',
    '[data-test-selector*="pbp"] a',
    '[data-a-target*="picture-by-picture"] div',
    '[data-a-target*="picture-by-picture"] span',
    '[data-a-target*="picture-by-picture"] p',
    '[data-a-target*="picture-by-picture"] button',
    '[data-a-target*="picture-by-picture"] a',
    ".right-column div",
    ".right-column span",
    ".right-column p",
    ".right-column a",
    ".right-column button",
    '[data-a-target*="right-column"] div',
    '[data-a-target*="right-column"] span',
    '[data-a-target*="right-column"] p',
    '[data-a-target*="right-column"] a',
    '[data-a-target*="right-column"] button',
    ".channel-root__right-column div",
    ".channel-root__right-column span",
    ".channel-root__right-column p",
    ".channel-root__right-column a",
    ".channel-root__right-column button"
  ].join(", ");
  var RIGHT_COLUMN_CONTAINER_SELECTOR = '.right-column, [data-a-target*="right-column"], .channel-root__right-column, [data-a-target="chat-room"]';
  var AD_FREE_SUB_UPSELL_RE = /(?:abonnieren\s+f[uü]r\s+werbefrei|subscribe\s+for\s+ad[- ]?free|werbefreies?\s+zuschauen|ad[- ]?free\s+viewing)/i;
  var AD_CTA_TEXT_RE = /^(?:weitere\s+informationen|more\s+information|learn\s+more|visit\s+advertiser|en\s+savoir\s+plus|m[aá]s\s+informaci[oó]n|saiba\s+mais|scopri\s+di\s+pi[uù]|meer\s+informatie|dowiedz\s+si[eę]\s+wi[eę]cej|daha\s+fazla\s+bilgi)\.?$/i;
  var COMBINED_CANDIDATE_SELECTOR = [
    ...COSMETIC_AD_SELECTORS,
    ...STRUCTURAL_PROMO_CANDIDATE_SELECTORS
  ].join(", ");
  var CHAT_SCOPED_PROMO_SELECTOR = '[data-test-selector="chat-private-callout-queue__callout-container"]';
  var CHAT_PROTECTED_SUBAREA_SELECTOR = '[data-a-target="chat-scroller"], [data-test-selector="chat-scrollable-area__message-container"], [role="log"], [data-a-target="chat-input"], [data-a-target="video-player"], .video-player';
  var PROMO_MODERATION_OR_SAFETY_RE = /(?:^|[-_.\s])(?:moderation|automod|security|safety|consent|login|error|warning|ban|timeout)(?:$|[-_.\s])/i;
  var PROMO_MULTILINGUAL_TEXT_RE = /(?:twitch turbo|werbefrei(?:es zuschauen)?|ad-free(?:\s+viewing)?|go\s+ad-free|prime gaming|animierte emotes|animated emotes|abonnieren\s+f[uü]r\s+werbefrei)/i;
  var AD_TRACKING_CLICK_HOST_RE = /(?:^|\.)(?:ads\.twitch\.tv|edge\.ads\.twitch\.tv|doubleclick\.net|googlesyndication\.com|amazon-adsystem\.com|adservice\.google\.)/i;
  var TWITCH_AD_REDIRECT_LINK_RE = /(?:^\/click\b|[?&](?:ad_redirect|ad_click|ttv_ad_id|ad_id)=)/i;
  var AD_CLICK_GUARD_SELECTOR = [
    '[data-a-target="video-ad-learn-more"]',
    '[data-a-target*="ad-learn-more"]',
    '[data-test-selector*="ad-learn-more"]',
    '[data-a-target="ad-Visit-Advertiser-Link"]',
    '[data-a-target*="ad-overlay"]',
    '[data-a-target*="commercial-break"]',
    '[data-a-target*="turbo-ad-free"]',
    '[data-a-target*="turbo-upsell"]',
    '[data-a-target*="turbo-promo"]',
    '[data-a-target*="pbp-ad"]',
    '[data-test-selector="sad-overlay"]',
    '[data-test-selector="sda-container"]',
    '[data-test-selector*="ad-overlay"]',
    "[data-ta-cosmetic-hidden]"
  ].join(", ");
  var PLAYER_AD_COPY_RE = /^(?:(?:.+?)\s+(?:macht\s+(?:gerade\s+)?eine\s+werbepause|is\s+taking\s+an\s+ad\s+break)|bleib\s+dran,?\s+um\s+(?:den\s+)?stream(?:er)?\s+zu\s+unterst[uü]tzen|stay\s+tuned\s+to\s+support\s+(?:the\s+)?stream(?:er)?|commercial\s+break(?:\s+in\s+progress)?|(?:werbeanzeige|ad)\s+\d+\s+(?:von|of)\s+\d+(?:\s*\(\d{1,2}:\d{2}\))?|(?:werbung|anzeige|advertisement|ad)(?:\s*:\s*|\s+(?:(?:beginnt|starts?)\s+in\s+)?)\d{1,2}:\d{2}|abonnieren\s+f[uü]r\s+werbefreies\s+zuschauen[^.\n]*|subscribe\s+for\s+ad-free\s+viewing[^.\n]*|werbung|advertisement|ad)\.?$/i;
  var PLAYER_AD_ATTR_RE = /(?:ad[-_](?:overlay|countdown|label|info|notice|banner|learn[-_]more|cta|visit|slot)|visit[-_]advertiser|sad[-_]overlay|stream[-_]display[-_]ad|sda[-_]overlay|outstream|pbp[-_]ad|turbo[-_]?(?:upsell|promo|ad[-_]?free|banner)|advertisement|commercial[-_]break)/i;
  var PLAYER_PROTECTED_CONTENT_RE = /(?:bonus[-_ ]?round|bonusrunde|gift[-_ ]?sub|geschenkabo|subscribe|subscription)/i;
  var PROMO_ACTION_SELECTOR = 'a[href*="/turbo"], a[href*="/products/turbo"], a[href*="gaming.amazon.com"], a[href*="twitch.amazon.com"], [data-a-target*="turbo"], [data-a-target*="prime-offer"], [data-a-target*="prime-promo"], [data-a-target*="emote-promo"], [data-a-target*="upsell"]';
  var CALLOUT_PRIMARY_SELECTOR = '[data-a-target="chat-private-callout__primary-button"]';
  var CALLOUT_CLOSE_SELECTOR = '[data-a-target*="close"], [data-test-selector*="close"], [data-a-target*="dismiss"]';
  var PROTECTED_SELECTORS = [
    "video",
    "#twitch-adblock-ui-host",
    '[data-a-target="player-controls"]',
    '[data-a-target="video-player"]',
    '[data-a-target="chat-scroller"]',
    ".chat-room",
    ".video-player",
    '[data-a-target*="subscribe"]',
    '[data-test-selector*="subscribe"]',
    '[data-a-target*="consent"]',
    "#onetrust-banner-sdk",
    '[data-a-target*="login"]',
    '[data-a-target*="passport"]',
    '[data-a-target="user-card-modal"]',
    '[data-a-target*="notification"]',
    '[role="alertdialog"]',
    '[role="dialog"]',
    '[role="alert"]',
    '[role="status"]',
    "[aria-live]",
    '[aria-modal="true"]'
  ];
  var COMBINED_PROTECTED_SELECTOR = PROTECTED_SELECTORS.join(", ");
  var VIDEO_CONTAINER_PROTECTED_SELECTORS = /* @__PURE__ */ new Set([
    '[data-a-target="video-player"]',
    ".video-player"
  ]);
  var CHAT_CONTAINER_PROTECTED_SELECTORS = /* @__PURE__ */ new Set([".chat-room"]);
  var COMBINED_VIDEO_CONTAINER_PROTECTED_SELECTOR = Array.from(VIDEO_CONTAINER_PROTECTED_SELECTORS).join(", ");
  var COMBINED_CHAT_CONTAINER_PROTECTED_SELECTOR = Array.from(CHAT_CONTAINER_PROTECTED_SELECTORS).join(", ");
  var COMBINED_NON_PLAYER_PROTECTED_SELECTOR = PROTECTED_SELECTORS.filter(
    (selector) => !VIDEO_CONTAINER_PROTECTED_SELECTORS.has(selector) && !CHAT_CONTAINER_PROTECTED_SELECTORS.has(selector)
  ).join(", ");
  var SEPARATE_AD_VIDEO_SELECTOR = 'video[data-a-target*="ad-video"]';
  var EXPLICIT_AD_CONTAINER_SELECTOR = [
    '[data-a-target*="display-ad"]',
    '[data-a-target*="companion-ad"]',
    '[data-a-target*="ad-overlay"]',
    '[data-a-target*="ad-popup"]',
    '[data-test-selector*="display-ad"]',
    '[data-test-selector="sda-container"]',
    '[data-test-selector="stream-display-ad"]',
    '[data-a-target="stream-display-ad"]',
    ".stream-display-ad",
    ".display-ad-banner"
  ].join(", ");
  var NON_AD_VIDEO_ATTR_RE = /(?:main|primary|preview|thumbnail|clip|vod|streamer|live-player|channel-player)/i;
  function isExplicitSeparateAdVideo(el2) {
    if (!el2 || typeof el2.matches !== "function") return false;
    if (!el2.tagName || String(el2.tagName).toLowerCase() !== "video") return false;
    try {
      if (!el2.matches(SEPARATE_AD_VIDEO_SELECTOR)) return false;
    } catch {
      return false;
    }
    const aTarget = String(el2.getAttribute?.("data-a-target") || "");
    const testSel = String(el2.getAttribute?.("data-test-selector") || "");
    const className = String(el2.getAttribute?.("class") || el2.className || "");
    const id = String(el2.id || "");
    if (NON_AD_VIDEO_ATTR_RE.test(aTarget) || NON_AD_VIDEO_ATTR_RE.test(testSel) || NON_AD_VIDEO_ATTR_RE.test(className) || NON_AD_VIDEO_ATTR_RE.test(id)) {
      return false;
    }
    let inAdContainer = false;
    let ancestor = el2.parentElement;
    while (ancestor) {
      try {
        if (ancestor.matches?.(EXPLICIT_AD_CONTAINER_SELECTOR)) {
          inAdContainer = true;
          break;
        }
      } catch {
      }
      ancestor = ancestor.parentElement;
    }
    if (!inAdContainer) return false;
    return true;
  }
  function isStructuralPromoElement(el2) {
    if (!el2 || typeof el2.matches !== "function") return false;
    if (isPlayerAdOverlayElement(el2)) return true;
    const aTarget = String(el2.getAttribute?.("data-a-target") || "");
    const testSel = String(el2.getAttribute?.("data-test-selector") || "");
    const role = String(el2.getAttribute?.("role") || "");
    const attrBlob = `${aTarget} ${testSel} ${role}`;
    if (PROMO_MODERATION_OR_SAFETY_RE.test(attrBlob)) return false;
    try {
      if (el2.matches(CHAT_SCOPED_PROMO_SELECTOR)) {
        const hasPrimary = Boolean(el2.querySelector?.(CALLOUT_PRIMARY_SELECTOR));
        const hasClose2 = Boolean(el2.querySelector?.(CALLOUT_CLOSE_SELECTOR));
        const hasPromoLink = Boolean(el2.querySelector?.(PROMO_ACTION_SELECTOR));
        return hasPrimary && hasClose2 || hasPromoLink;
      }
      const isContainerCandidate = el2.matches(COMBINED_STRUCTURAL_PROMO_SELECTOR);
      if (!isContainerCandidate) return false;
      const hasPromoAction = Boolean(el2.querySelector?.(PROMO_ACTION_SELECTOR)) || el2.matches(PROMO_ACTION_SELECTOR);
      const hasClose = Boolean(el2.querySelector?.(CALLOUT_CLOSE_SELECTOR));
      if (!hasPromoAction && !hasClose) return false;
      const hasAttrPromoCue = /(?:turbo|prime-offer|prime-promo|upsell|emote-promo)/i.test(attrBlob);
      const textContent = typeof el2.textContent === "string" ? el2.textContent.slice(0, 400) : "";
      const hasTextCue = textContent.length > 0 && PROMO_MULTILINGUAL_TEXT_RE.test(textContent);
      if (hasPromoAction && (hasClose || hasAttrPromoCue || hasTextCue)) {
        return true;
      }
      if (hasClose && (hasAttrPromoCue || hasTextCue && hasPromoAction)) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }
  function isExternalAdvertiserUrl(rawHref, baseUrl = "https://www.twitch.tv/") {
    if (!rawHref || typeof rawHref !== "string" || rawHref.startsWith("#")) return false;
    try {
      const parsed = new URL(rawHref, baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const host = parsed.hostname.toLowerCase();
      if (AD_TRACKING_CLICK_HOST_RE.test(host)) return true;
      return host !== "www.twitch.tv" && host !== "twitch.tv" && host !== "m.twitch.tv" && !host.endsWith(".twitch.tv");
    } catch {
      return false;
    }
  }
  function isAdFreeSubUpsellNode(el2) {
    if (!el2 || typeof el2.matches !== "function") return false;
    const tag = String(el2.tagName || "").toLowerCase();
    if (!["div", "span", "p", "h2", "h3", "a", "button"].includes(tag)) return false;
    const role = String(el2.getAttribute?.("role") || "").toLowerCase();
    if (role === "dialog" || role === "alertdialog") return false;
    const aTarget = String(el2.getAttribute?.("data-a-target") || "");
    if (aTarget === "subscribe-button" || aTarget === "gift-button") return false;
    const text = typeof el2.textContent === "string" ? el2.textContent.replace(/\s+/g, " ").trim().slice(0, 220) : "";
    if (!text || !AD_FREE_SUB_UPSELL_RE.test(text)) return false;
    if (typeof el2.querySelector === "function" && el2.querySelector('video, [data-a-target="player-controls"], [data-a-target="chat-scroller"], [data-a-target="chat-input"]')) {
      return false;
    }
    return true;
  }
  function isPlayerAdOverlayElement(el2, { adBreakActive = false, baseUrl = "https://www.twitch.tv/" } = {}) {
    if (!el2 || typeof el2.matches !== "function") return false;
    const isAdFreeUpsell = isAdFreeSubUpsellNode(el2);
    let inPlayer = false;
    let inRightColumn = false;
    let adAttribute = false;
    let ancestor = el2;
    for (let depth = 0; ancestor && depth < 10; depth += 1, ancestor = ancestor.parentElement) {
      try {
        if (ancestor.matches(PLAYER_CONTAINER_SELECTOR)) inPlayer = true;
        if (ancestor.matches(RIGHT_COLUMN_CONTAINER_SELECTOR)) inRightColumn = true;
        if (ancestor !== el2 && ancestor.matches('[role="dialog"], [role="alertdialog"]')) return false;
        if (isAdFreeUpsell && ancestor.matches(CHAT_PROTECTED_SUBAREA_SELECTOR) && !ancestor.matches('[data-a-target="video-player"], .video-player')) {
          return false;
        }
      } catch {
        return false;
      }
      const attrBlob = `${ancestor.getAttribute?.("data-a-target") || ""} ${ancestor.getAttribute?.("data-test-selector") || ""} ${ancestor.getAttribute?.("class") || ancestor.className || ""}`;
      if (!isAdFreeUpsell && PLAYER_PROTECTED_CONTENT_RE.test(attrBlob)) return false;
      if (PLAYER_AD_ATTR_RE.test(attrBlob)) adAttribute = true;
    }
    if (isAdFreeUpsell && (inPlayer || inRightColumn || adAttribute)) return true;
    if (!inPlayer) return false;
    if (adAttribute) return true;
    const tag = String(el2.tagName || "").toLowerCase();
    if (!["div", "span", "p", "h2", "h3", "button", "a"].includes(tag)) return false;
    const role = String(el2.getAttribute?.("role") || "").toLowerCase();
    if (role === "dialog" || role === "alertdialog" || role === "alert") return false;
    const text = typeof el2.textContent === "string" ? el2.textContent.replace(/\s+/g, " ").trim().slice(0, 180) : "";
    if (!text || !isAdFreeUpsell && PLAYER_PROTECTED_CONTENT_RE.test(text)) return false;
    if (PLAYER_AD_COPY_RE.test(text)) return true;
    if (AD_CTA_TEXT_RE.test(text)) {
      if (adBreakActive) return true;
      const isInteractiveCta = tag === "a" || tag === "button" || role === "button" || el2.getAttribute?.("tabindex") === "0";
      const ownHref = el2.getAttribute?.("href");
      if (ownHref && isExternalAdvertiserUrl(ownHref, baseUrl)) return true;
      const nestedAnchor = typeof el2.querySelector === "function" ? el2.querySelector("a[href]") : null;
      if (nestedAnchor && isExternalAdvertiserUrl(nestedAnchor.getAttribute?.("href"), baseUrl)) return true;
      let parent = el2.parentElement;
      for (let depth = 0; parent && depth < 6; depth += 1, parent = parent.parentElement) {
        const parentText = typeof parent.textContent === "string" ? parent.textContent.replace(/\s+/g, " ").trim().slice(0, 300) : "";
        const parentAttrs = `${parent.getAttribute?.("data-a-target") || ""} ${parent.getAttribute?.("data-test-selector") || ""} ${parent.getAttribute?.("class") || parent.className || ""}`;
        if (PLAYER_AD_ATTR_RE.test(parentAttrs) || PLAYER_AD_COPY_RE.test(parentText) || PROMO_MULTILINGUAL_TEXT_RE.test(parentText)) return true;
        const parentHref = parent.getAttribute?.("href");
        if (parentHref && isExternalAdvertiserUrl(parentHref, baseUrl)) return true;
        if (isInteractiveCta && /(?:ad[-_]?slot|advertiser|sponsor|commercial|pbp)/i.test(parentAttrs)) return true;
      }
    }
    return false;
  }
  function isExplicitChatScopedPromo(el2) {
    if (!el2 || typeof el2.matches !== "function") return false;
    try {
      if (!el2.matches(CHAT_SCOPED_PROMO_SELECTOR)) return false;
      let ancestor = el2.parentElement;
      while (ancestor) {
        if (ancestor.matches?.(CHAT_PROTECTED_SUBAREA_SELECTOR)) return false;
        ancestor = ancestor.parentElement;
      }
      return isStructuralPromoElement(el2);
    } catch {
      return false;
    }
  }
  function matchesCosmeticAdCandidate(el2, options = {}) {
    if (!el2 || typeof el2.matches !== "function") return false;
    try {
      if (el2.matches(COMBINED_AD_SELECTOR)) return true;
    } catch {
    }
    if (isPlayerAdOverlayElement(el2, options)) return true;
    return isStructuralPromoElement(el2);
  }
  function classifyProtection(el2, options = {}) {
    if (!el2 || typeof el2.matches !== "function") return "protected-self";
    if (el2.id === "twitch-adblock-ui-host") return "protected-self";
    const isVideoTag = Boolean(el2.tagName && String(el2.tagName).toLowerCase() === "video");
    const separateAdVideo = isVideoTag && isExplicitSeparateAdVideo(el2);
    const adFreeUpsell = isAdFreeSubUpsellNode(el2);
    const playerAdOverlay = isPlayerAdOverlayElement(el2, options);
    if (isVideoTag && !separateAdVideo) return "protected-self";
    const chatScopedPromo = isExplicitChatScopedPromo(el2);
    try {
      const ownProtectedMatch = el2.matches(COMBINED_PROTECTED_SELECTOR);
      const isAdStatusOnly = playerAdOverlay && el2.matches('[role="status"], [aria-live]');
      const isAdFreeSubscribeOnly = adFreeUpsell && el2.matches('[data-a-target*="subscribe"], [data-test-selector*="subscribe"]') && el2.getAttribute?.("data-a-target") !== "subscribe-button";
      if (!separateAdVideo && ownProtectedMatch && !isAdStatusOnly && !isAdFreeSubscribeOnly) return "protected-self";
      if (typeof el2.querySelector === "function" && el2.querySelector(COMBINED_PROTECTED_SELECTOR)) {
        const hasOnlyAdFreeSub = adFreeUpsell && !el2.querySelector('video, [data-a-target="player-controls"], [data-a-target="chat-scroller"], [data-a-target="subscribe-button"], [data-a-target="gift-button"], [role="dialog"], [role="alertdialog"]');
        if (!hasOnlyAdFreeSub) return "protected-descendant";
      }
      let ancestor = el2.parentElement;
      while (ancestor) {
        if (ancestor.matches?.(COMBINED_NON_PLAYER_PROTECTED_SELECTOR)) {
          if (!(playerAdOverlay && ancestor.matches('[role="status"], [aria-live]'))) return "protected-ancestor";
        }
        if (ancestor.matches?.(COMBINED_VIDEO_CONTAINER_PROTECTED_SELECTOR)) {
          ancestor = ancestor.parentElement;
          continue;
        }
        if (ancestor.matches?.(COMBINED_CHAT_CONTAINER_PROTECTED_SELECTOR)) {
          if (chatScopedPromo) {
            ancestor = ancestor.parentElement;
            continue;
          }
          return "protected-ancestor";
        }
        ancestor = ancestor.parentElement;
      }
    } catch {
      return "protected-self";
    }
    return null;
  }
  var CosmeticAdFilter = class {
    constructor({ doc = typeof document !== "undefined" ? document : null, win = typeof window !== "undefined" ? window : null, logger = null } = {}) {
      this.doc = doc;
      this.win = win;
      this.logger = logger;
      this.markerValue = null;
      this.enabled = false;
      this.adBreakActive = false;
      this.lastOverlaySkippedReason = null;
      this.lastOverlayHiddenReason = null;
      this.observer = null;
      this.pendingRoots = /* @__PURE__ */ new Set();
      this.flushScheduled = false;
      this.elementsHiddenCount = 0;
      this.hiddenElements = /* @__PURE__ */ new Map();
      this.navCleanups = [];
      this.clickGuardCleanups = [];
      this.adClicksBlockedCount = 0;
      this.pendingDomReady = null;
      this.origPushState = null;
      this.origReplaceState = null;
      this.diagnostics = {
        filterInitialized: 0,
        domScans: 0,
        chatMutationsSkipped: 0,
        candidateDetected: 0,
        candidateClassified: 0,
        candidateRejected: 0,
        protectedElementSkipped: 0,
        protectedSelfSkipped: 0,
        protectedAncestorSkipped: 0,
        protectedDescendantSkipped: 0,
        markerApplied: 0,
        markerRestored: 0,
        cssEffectivenessVerified: 0,
        cssEffectivenessFailed: 0,
        cssEffectivenessNotMeasured: 0,
        navigationReconciliation: 0,
        observerCleanup: 0,
        filterDisabled: 0
      };
    }
    #incDiag(key) {
      if (this.diagnostics[key] < 1e6) {
        this.diagnostics[key] += 1;
      }
    }
    setEnabled(nextEnabled) {
      const target = Boolean(nextEnabled);
      if (target === this.enabled) return;
      this.enabled = target;
      if (target) {
        this.#start();
      } else {
        this.destroy();
      }
    }
    setAdBreakActive(active) {
      const next = Boolean(active);
      if (next === this.adBreakActive) return;
      this.adBreakActive = next;
      if (this.enabled && this.doc?.documentElement) {
        this.pendingRoots.add(this.doc.body || this.doc.documentElement);
        this.#scheduleFlush();
      }
    }
    #measureCssEffectiveness() {
      const getComputed = typeof this.doc?.defaultView?.getComputedStyle === "function" ? this.doc.defaultView.getComputedStyle.bind(this.doc.defaultView) : typeof globalThis.getComputedStyle === "function" ? globalThis.getComputedStyle : null;
      let verified = 0;
      let failed = 0;
      let notMeasured = 0;
      const maxChecks = 32;
      let checked = 0;
      for (const [el2, record] of this.hiddenElements.entries()) {
        if (checked >= maxChecks) {
          notMeasured += this.hiddenElements.size - checked;
          break;
        }
        checked += 1;
        if (!el2 || el2.isConnected === false || el2.getAttribute?.(HIDDEN_ATTR) !== record?.markerValue) {
          notMeasured += 1;
          continue;
        }
        if (!getComputed) {
          notMeasured += 1;
          continue;
        }
        try {
          const computed = getComputed(el2);
          if (!computed || typeof computed.display !== "string") {
            notMeasured += 1;
          } else if (computed.display === "none") {
            verified += 1;
          } else {
            failed += 1;
          }
        } catch {
          notMeasured += 1;
        }
      }
      return { verified, failed, notMeasured };
    }
    getStats() {
      const d = this.diagnostics;
      const styleEl = this.doc?.getElementById?.(COSMETIC_STYLE_ID) ?? null;
      const styleInjected = Boolean(
        styleEl && (!this.markerValue || typeof styleEl.textContent !== "string" || styleEl.textContent.includes(this.markerValue))
      );
      const effectiveness = this.#measureCssEffectiveness();
      d.cssEffectivenessVerified = effectiveness.verified;
      d.cssEffectivenessFailed = effectiveness.failed;
      d.cssEffectivenessNotMeasured = effectiveness.notMeasured;
      return {
        enabled: this.enabled,
        elementsHiddenCount: this.elementsHiddenCount,
        currentlyHiddenCount: this.hiddenElements.size,
        observerActive: this.observer !== null,
        styleInjected,
        candidatesDetected: d.candidateDetected,
        protectedRejected: d.protectedElementSkipped,
        protectedByCategory: {
          self: d.protectedSelfSkipped,
          ancestor: d.protectedAncestorSkipped,
          descendant: d.protectedDescendantSkipped
        },
        markersApplied: d.markerApplied,
        markersRestored: d.markerRestored,
        adClicksBlockedCount: this.adClicksBlockedCount,
        adBreakActive: this.adBreakActive,
        lastOverlayHiddenReason: this.lastOverlayHiddenReason,
        lastOverlaySkippedReason: this.lastOverlaySkippedReason,
        navigationReconciliations: d.navigationReconciliation,
        cssEffectivenessVerified: effectiveness.verified,
        cssEffectivenessFailures: effectiveness.failed,
        cssEffectivenessNotMeasured: effectiveness.notMeasured,
        diagnostics: { ...d }
      };
    }
    #start() {
      if (!this.doc) return;
      this.#incDiag("filterInitialized");
      this.markerValue = `ta-cosmetic-${(++nextMarkerOwnerId).toString(36)}`;
      this.#injectStyles();
      this.#attachObserver();
      this.#attachAdClickGuard();
      this.#scanSubtree(this.doc.body || this.doc.documentElement);
      this.#attachNavigationHooks();
      if ((!this.doc.body || !this.observer || !this.doc.getElementById?.(COSMETIC_STYLE_ID)) && !this.pendingDomReady) {
        if (typeof this.doc.addEventListener === "function") {
          const onDomReady = () => {
            this.pendingDomReady = null;
            if (!this.enabled) return;
            this.#injectStyles();
            this.#attachObserver();
            this.#scanSubtree(this.doc.body || this.doc.documentElement);
          };
          this.pendingDomReady = onDomReady;
          this.doc.addEventListener("DOMContentLoaded", onDomReady, { once: true });
        }
      }
    }
    #injectStyles() {
      if (!this.doc?.createElement || !this.markerValue) return;
      const expectedCss = PAGE_COSMETIC_STYLES.replaceAll("__COSMETIC_MARKER_VALUE__", this.markerValue);
      const existing = this.doc.getElementById?.(COSMETIC_STYLE_ID);
      if (existing) {
        if (existing.textContent !== expectedCss) {
          existing.textContent = expectedCss;
        }
        return;
      }
      const mountTarget = this.doc.head || this.doc.documentElement;
      if (!mountTarget?.appendChild) return;
      const style = this.doc.createElement("style");
      style.id = COSMETIC_STYLE_ID;
      style.textContent = expectedCss;
      mountTarget.appendChild(style);
    }
    #removeStyles() {
      try {
        this.doc?.getElementById?.(COSMETIC_STYLE_ID)?.remove?.();
      } catch {
      }
    }
    #drainObserverRecords(schedule = false) {
      if (!this.observer || typeof this.observer.takeRecords !== "function") return;
      try {
        const records = this.observer.takeRecords();
        if (this.#processMutations(records) && schedule) this.#scheduleFlush();
      } catch {
      }
    }
    #pruneDetachedAndEnforceCap() {
      this.#drainObserverRecords(true);
      for (const [el2, record] of this.hiddenElements.entries()) {
        if (!el2 || el2.isConnected === false) {
          this.hiddenElements.delete(el2);
          this.#restoreElement(el2, record);
        }
      }
      while (this.hiddenElements.size >= MAX_HIDDEN_ELEMENTS) {
        const oldest = this.hiddenElements.entries().next();
        if (oldest.done) break;
        const [oldestEl, oldestRecord] = oldest.value;
        this.hiddenElements.delete(oldestEl);
        this.#restoreElement(oldestEl, oldestRecord);
      }
    }
    #getScanOptions() {
      return {
        adBreakActive: this.adBreakActive,
        baseUrl: this.win?.location?.href || "https://www.twitch.tv/"
      };
    }
    #reconcileHiddenElements() {
      const scanOpts = this.#getScanOptions();
      for (const [el2, record] of this.hiddenElements.entries()) {
        if (!el2 || el2.isConnected === false) {
          this.hiddenElements.delete(el2);
          this.#restoreElement(el2, record);
          continue;
        }
        const stillMatchesAd = matchesCosmeticAdCandidate(el2, scanOpts);
        if (!stillMatchesAd || classifyProtection(el2, scanOpts) !== null) {
          this.hiddenElements.delete(el2);
          this.#restoreElement(el2, record);
        }
      }
    }
    #hideElement(el2) {
      if (!el2 || el2.isConnected === false) return false;
      this.#incDiag("candidateDetected");
      const scanOpts = this.#getScanOptions();
      const protection = classifyProtection(el2, scanOpts);
      if (protection !== null) {
        this.#incDiag("protectedElementSkipped");
        this.lastOverlaySkippedReason = protection;
        if (protection === "protected-self") this.#incDiag("protectedSelfSkipped");
        if (protection === "protected-ancestor") this.#incDiag("protectedAncestorSkipped");
        if (protection === "protected-descendant") this.#incDiag("protectedDescendantSkipped");
        return false;
      }
      const existingMarker = el2.getAttribute?.(HIDDEN_ATTR);
      if (existingMarker !== null && existingMarker !== void 0) {
        if (this.hiddenElements.has(el2) && existingMarker === this.hiddenElements.get(el2)?.markerValue) {
          return false;
        }
        this.#incDiag("candidateRejected");
        return false;
      }
      try {
        this.#incDiag("candidateClassified");
        if (!this.hiddenElements.has(el2)) {
          if (this.hiddenElements.size >= MAX_HIDDEN_ELEMENTS) {
            this.#pruneDetachedAndEnforceCap();
          }
          this.hiddenElements.set(el2, {
            markerValue: this.markerValue
          });
        }
        const record = this.hiddenElements.get(el2);
        el2.setAttribute?.(HIDDEN_ATTR, record.markerValue);
        this.elementsHiddenCount += 1;
        this.#incDiag("markerApplied");
        this.lastOverlayHiddenReason = isAdFreeSubUpsellNode(el2) ? "ad-free-upsell" : isPlayerAdOverlayElement(el2, scanOpts) ? "player-ad-overlay" : "ad-selector-or-promo";
        if (this.diagnostics.markerApplied <= 40 || this.diagnostics.markerApplied % 25 === 0) {
          this.logger?.debug?.("Cosmetic", "Hidden ad/promo overlay", {
            tag: String(el2.tagName || "").toLowerCase(),
            reason: this.lastOverlayHiddenReason,
            aTarget: String(el2.getAttribute?.("data-a-target") || "").slice(0, 64) || null,
            testSelector: String(el2.getAttribute?.("data-test-selector") || "").slice(0, 64) || null,
            totalHidden: this.elementsHiddenCount
          });
        }
        return true;
      } catch {
        return false;
      }
    }
    #restoreElement(el2, record) {
      if (!el2 || !record) return;
      try {
        if (el2.getAttribute?.(HIDDEN_ATTR) === record.markerValue) {
          el2.removeAttribute?.(HIDDEN_ATTR);
          this.#incDiag("markerRestored");
        }
      } catch {
      }
    }
    restoreAll() {
      this.#drainObserverRecords(false);
      for (const [el2, record] of this.hiddenElements.entries()) {
        this.#restoreElement(el2, record);
      }
      this.hiddenElements.clear();
      this.pendingRoots.clear();
    }
    #scanSubtree(root) {
      if (!this.enabled || !root) return;
      this.#incDiag("domScans");
      const scanOpts = { adBreakActive: this.adBreakActive, baseUrl: this.win?.location?.href || "https://www.twitch.tv/" };
      if (matchesCosmeticAdCandidate(root, scanOpts)) {
        this.#hideElement(root);
      }
      if (typeof root.querySelectorAll === "function") {
        let adMatches = [];
        try {
          adMatches = root.querySelectorAll(COMBINED_AD_SELECTOR);
        } catch {
          adMatches = [];
        }
        const seen = /* @__PURE__ */ new Set();
        for (const el2 of adMatches) {
          seen.add(el2);
          this.#hideElement(el2);
        }
        let promoMatches = [];
        try {
          promoMatches = root.querySelectorAll(COMBINED_STRUCTURAL_PROMO_SELECTOR);
        } catch {
          promoMatches = [];
        }
        for (const el2 of promoMatches) {
          if (!seen.has(el2) && isStructuralPromoElement(el2)) {
            this.#hideElement(el2);
          }
        }
        let playerCopyMatches = [];
        try {
          playerCopyMatches = root.querySelectorAll(PLAYER_AD_COPY_CANDIDATE_SELECTOR);
        } catch {
          playerCopyMatches = [];
        }
        for (const el2 of playerCopyMatches) {
          if (!seen.has(el2) && isPlayerAdOverlayElement(el2, scanOpts)) this.#hideElement(el2);
        }
      }
    }
    #scheduleFlush() {
      if (this.flushScheduled || !this.enabled) return;
      this.flushScheduled = true;
      queueMicrotask(() => {
        this.flushScheduled = false;
        if (!this.enabled) {
          this.pendingRoots.clear();
          return;
        }
        this.#reconcileHiddenElements();
        const rawRoots = Array.from(this.pendingRoots);
        this.pendingRoots.clear();
        const roots = rawRoots.length <= 1 ? rawRoots.filter((r) => r && r.isConnected !== false) : rawRoots.filter(
          (r, i) => r && r.isConnected !== false && !rawRoots.some(
            (other, j) => i !== j && other && typeof other.contains === "function" && other.contains(r)
          )
        );
        for (const root of roots) {
          this.#scanSubtree(root);
        }
      });
    }
    #isPureChatMessageNode(node) {
      if (!node) return false;
      const el2 = node.nodeType === 1 ? node : node.parentElement;
      if (!el2 || typeof el2.closest !== "function") return false;
      try {
        const inChat = el2.closest('[data-a-target="chat-scroller"], [data-test-selector="chat-scrollable-area__message-container"], [role="log"]');
        if (!inChat) return false;
        if (el2.matches?.(CHAT_SCOPED_PROMO_SELECTOR) || el2.closest?.(CHAT_SCOPED_PROMO_SELECTOR)) return false;
        if (el2.matches?.('[data-a-target*="ad-"], [data-a-target*="promo"], [data-a-target*="turbo"], [data-a-target*="upsell"], [data-test-selector*="promo"], [data-test-selector*="turbo"], [data-test-selector*="upsell"]')) return false;
        if (typeof el2.querySelector === "function") {
          if (el2.querySelector(`${CHAT_SCOPED_PROMO_SELECTOR}, [data-a-target*="ad-"], [data-a-target*="promo"], [data-a-target*="turbo"], [data-a-target*="upsell"], a[href*="/click"], a[href*="/turbo"]`)) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    }
    #processMutations(mutations) {
      if (!Array.isArray(mutations) || mutations.length === 0) return false;
      let sawMutation = false;
      for (const mutation of mutations) {
        if (mutation.type === "characterData" && mutation.target) {
          const parent = mutation.target.parentElement;
          if (parent) {
            if (this.#isPureChatMessageNode(parent)) {
              this.#incDiag("chatMutationsSkipped");
              continue;
            }
            this.pendingRoots.add(parent);
          }
          sawMutation = true;
          continue;
        }
        if (mutation.type === "attributes" && mutation.target) {
          const tracked = this.hiddenElements.get(mutation.target);
          if (tracked && mutation.attributeName === HIDDEN_ATTR) {
            if (mutation.oldValue === tracked.markerValue) {
              this.hiddenElements.delete(mutation.target);
            } else if (mutation.target.getAttribute?.(HIDDEN_ATTR) === tracked.markerValue) {
              continue;
            }
          }
          if (this.#isPureChatMessageNode(mutation.target)) {
            this.#incDiag("chatMutationsSkipped");
            continue;
          }
          const docRoot = this.doc?.body || this.doc?.documentElement;
          if (!docRoot || !this.pendingRoots.has(docRoot)) {
            this.pendingRoots.add(mutation.target);
          }
          sawMutation = true;
          continue;
        }
        if (mutation.removedNodes && mutation.removedNodes.length > 0) {
          sawMutation = true;
        }
        if (!mutation.addedNodes) continue;
        for (const node of mutation.addedNodes) {
          if (node && (node.nodeType === 1 || typeof node.querySelectorAll === "function")) {
            if (this.#isPureChatMessageNode(node)) {
              this.#incDiag("chatMutationsSkipped");
              continue;
            }
            this.pendingRoots.add(node);
            sawMutation = true;
          }
        }
      }
      if (this.pendingRoots.size > MAX_PENDING_ROOTS) {
        this.pendingRoots.clear();
        const fallbackRoot = this.doc?.body || this.doc?.documentElement;
        if (fallbackRoot) this.pendingRoots.add(fallbackRoot);
      }
      return sawMutation;
    }
    #attachObserver() {
      if (this.observer || !this.doc?.documentElement) return;
      const ObserverCtor = this.win?.MutationObserver || globalThis.MutationObserver;
      if (typeof ObserverCtor !== "function") return;
      const observer = new ObserverCtor((mutations) => {
        if (!this.enabled || this.observer !== observer) return;
        if (this.#processMutations(mutations)) {
          this.#scheduleFlush();
        }
      });
      this.observer = observer;
      observer.observe(this.doc.body || this.doc.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: [
          "class",
          "id",
          "role",
          "href",
          "data-a-target",
          "data-test-selector",
          "aria-live",
          "aria-modal",
          "src",
          HIDDEN_ATTR
        ]
      });
    }
    #classifyAdClickTarget(target) {
      if (!target || typeof target !== "object") return null;
      const startEl = target.nodeType === 1 ? target : target.parentElement;
      if (!startEl || typeof startEl.closest !== "function") return null;
      try {
        if (startEl.closest('#twitch-adblock-ui-host, [data-a-target="player-controls"], [role="dialog"], [role="alertdialog"], [data-a-target*="subscribe"], [data-test-selector*="subscribe"]')) {
          return null;
        }
        const scanOpts = this.#getScanOptions();
        const adEl = startEl.closest(AD_CLICK_GUARD_SELECTOR);
        if (adEl && classifyProtection(adEl, scanOpts) === null) return { reason: "ad-selector", tag: String(adEl.tagName || "").toLowerCase() };
        const playerRoot = startEl.closest(PLAYER_CONTAINER_SELECTOR);
        if (!playerRoot) return null;
        if (isPlayerAdOverlayElement(startEl, scanOpts)) return { reason: "player-ad-overlay", tag: String(startEl.tagName || "").toLowerCase() };
        const anchor = startEl.closest("a[href]");
        if (anchor) {
          const rawHref = String(anchor.getAttribute?.("href") || "");
          if (!rawHref || rawHref.startsWith("#")) return null;
          try {
            const parsed = new URL(rawHref, this.win?.location?.href || "https://www.twitch.tv/");
            const host = parsed.hostname.toLowerCase();
            if (AD_TRACKING_CLICK_HOST_RE.test(host)) {
              return { reason: "ad-tracking-host", host };
            }
            const isExternalHost = host !== "www.twitch.tv" && host !== "twitch.tv" && host !== "m.twitch.tv" && !host.endsWith(".twitch.tv");
            if (!isExternalHost && TWITCH_AD_REDIRECT_LINK_RE.test(`${parsed.pathname}${parsed.search}`)) {
              return { reason: "twitch-ad-redirect-link", host };
            }
            if (isExternalHost) {
              const pRect = playerRoot.getBoundingClientRect?.();
              const aRect = anchor.getBoundingClientRect?.();
              const pArea = pRect ? Math.max(0, pRect.width) * Math.max(0, pRect.height) : 0;
              const aArea = aRect ? Math.max(0, aRect.width) * Math.max(0, aRect.height) : 0;
              if (pArea > 0 && aArea >= pArea * 0.5) {
                return { reason: "transparent-player-click-overlay", host };
              }
              const label = String(anchor.textContent || "").trim();
              if (AD_CTA_TEXT_RE.test(label)) {
                return { reason: "ad-cta-external-link", host };
              }
            }
          } catch {
            return null;
          }
        }
        const interactiveEl = startEl.closest('button, [role="button"], [role="link"]');
        if (interactiveEl && !interactiveEl.closest('[data-a-target="player-controls"], [data-a-target="player-overlay-click-handler"]')) {
          const label = String(interactiveEl.textContent || "").replace(/\s+/g, " ").trim();
          if (AD_CTA_TEXT_RE.test(label)) {
            return { reason: "ad-cta-button", tag: String(interactiveEl.tagName || "").toLowerCase() };
          }
          if (interactiveEl.getAttribute?.("role") === "link") {
            const pRect = playerRoot.getBoundingClientRect?.();
            const iRect = interactiveEl.getBoundingClientRect?.();
            const pArea = pRect ? Math.max(0, pRect.width) * Math.max(0, pRect.height) : 0;
            const iArea = iRect ? Math.max(0, iRect.width) * Math.max(0, iRect.height) : 0;
            if (pArea > 0 && iArea >= pArea * 0.5) {
              return { reason: "transparent-player-role-link", tag: String(interactiveEl.tagName || "").toLowerCase() };
            }
          }
        }
      } catch {
        return null;
      }
      return null;
    }
    #attachAdClickGuard() {
      if (!this.doc || typeof this.doc.addEventListener !== "function" || this.clickGuardCleanups.length > 0) return;
      const recentBlockedByTarget = /* @__PURE__ */ new WeakMap();
      const onAdClick = (event) => {
        if (!this.enabled) return;
        if (event?.type === "keydown" && event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
        const rawTarget = event?.target;
        if (rawTarget?.id === "twitch-adblock-ui-host" || rawTarget?.closest?.('#twitch-adblock-ui-host, [data-ta-safe-link="1"]')) return;
        const match = this.#classifyAdClickTarget(rawTarget);
        if (!match) return;
        try {
          event.preventDefault?.();
        } catch {
        }
        try {
          event.stopImmediatePropagation?.();
        } catch {
        }
        try {
          event.stopPropagation?.();
        } catch {
        }
        const now = Date.now();
        const targetKey = rawTarget && typeof rawTarget === "object" ? rawTarget : null;
        const lastBlockedAt = targetKey ? recentBlockedByTarget.get(targetKey) || 0 : 0;
        if (targetKey && lastBlockedAt > 0 && now - lastBlockedAt < 400) {
          return;
        }
        if (targetKey) recentBlockedByTarget.set(targetKey, now);
        this.adClicksBlockedCount += 1;
        if (this.adClicksBlockedCount <= 20 || this.adClicksBlockedCount % 10 === 0) {
          this.logger?.info?.("Cosmetic", "Blocked ad click-through interaction", {
            eventType: event?.type || "click",
            reason: match.reason,
            host: match.host || null,
            adClicksBlockedCount: this.adClicksBlockedCount
          });
        }
      };
      const events = ["click", "auxclick", "pointerdown", "mousedown", "touchstart", "keydown"];
      for (const type of events) {
        const options = type === "touchstart" ? { capture: true, passive: false } : true;
        this.doc.addEventListener(type, onAdClick, options);
        this.clickGuardCleanups.push(() => {
          try {
            this.doc.removeEventListener(type, onAdClick, options);
          } catch {
          }
        });
      }
    }
    #attachNavigationHooks() {
      if (!this.win || this.navCleanups.length > 0) return;
      const onNavigate = () => {
        if (!this.enabled) return;
        this.#incDiag("navigationReconciliation");
        this.#injectStyles();
        this.#attachObserver();
        const root = this.doc?.body || this.doc?.documentElement;
        if (root) {
          this.pendingRoots.add(root);
          this.#scheduleFlush();
        }
      };
      if (typeof this.win.addEventListener === "function") {
        this.win.addEventListener("popstate", onNavigate);
        this.win.addEventListener("hashchange", onNavigate);
        this.navCleanups.push(() => {
          this.win.removeEventListener("popstate", onNavigate);
          this.win.removeEventListener("hashchange", onNavigate);
        });
      }
      const hist = this.win.history;
      if (hist && typeof hist.pushState === "function" && !this.origPushState) {
        this.origPushState = hist.pushState;
        this.origReplaceState = hist.replaceState;
        hist.pushState = (...args) => {
          const ret = this.origPushState.apply(hist, args);
          onNavigate();
          return ret;
        };
        if (typeof this.origReplaceState === "function") {
          hist.replaceState = (...args) => {
            const ret = this.origReplaceState.apply(hist, args);
            onNavigate();
            return ret;
          };
        }
        this.navCleanups.push(() => {
          if (this.origPushState) hist.pushState = this.origPushState;
          if (this.origReplaceState) hist.replaceState = this.origReplaceState;
          this.origPushState = null;
          this.origReplaceState = null;
        });
      }
    }
    destroy() {
      this.enabled = false;
      this.flushScheduled = false;
      this.pendingRoots.clear();
      if (this.pendingDomReady) {
        try {
          this.doc?.removeEventListener?.("DOMContentLoaded", this.pendingDomReady);
        } catch {
        }
        this.pendingDomReady = null;
      }
      const observer = this.observer;
      if (observer) {
        this.#drainObserverRecords(false);
        this.observer = null;
        this.#incDiag("observerCleanup");
        try {
          observer.disconnect();
        } catch {
        }
      }
      this.#incDiag("filterDisabled");
      this.logger?.debug?.("Cosmetic", "Cosmetic filter disabled", {
        diagnostics: { ...this.diagnostics }
      });
      this.pendingRoots.clear();
      for (const cleanup of this.clickGuardCleanups) {
        try {
          cleanup();
        } catch {
        }
      }
      this.clickGuardCleanups = [];
      for (const cleanup of this.navCleanups) {
        try {
          cleanup();
        } catch {
        }
      }
      this.navCleanups = [];
      this.restoreAll();
      this.#removeStyles();
    }
  };

  // src/ui/theme.js
  var DEFAULT_ACCENT_HEX = "#0a84ff";
  var ACCENT_PRESETS = Object.freeze([
    Object.freeze({ id: "ocean", label: "Ocean Blue", hex: "#0a84ff" }),
    Object.freeze({ id: "indigo", label: "Indigo", hex: "#5e5ce6" }),
    Object.freeze({ id: "teal", label: "Teal", hex: "#30b0c7" }),
    Object.freeze({ id: "emerald", label: "Emerald", hex: "#30d158" }),
    Object.freeze({ id: "amber", label: "Amber", hex: "#ff9f0a" }),
    Object.freeze({ id: "graphite", label: "Graphite", hex: "#8e8e93" })
  ]);
  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }
  function normalizeHex(input) {
    if (typeof input !== "string") return null;
    const trimmed = input.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
    if (/^[0-9a-f]{6}$/.test(trimmed)) return `#${trimmed}`;
    if (/^#?[0-9a-f]{3}$/.test(trimmed)) {
      const raw = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
      return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
    }
    return null;
  }
  function hexToRgb(hex) {
    const normalized = normalizeHex(hex) || DEFAULT_ACCENT_HEX;
    const value = parseInt(normalized.slice(1), 16);
    return {
      r: value >> 16 & 255,
      g: value >> 8 & 255,
      b: value & 255
    };
  }
  function rgbToHex({ r, g, b }) {
    const toByte = (n) => clamp(Math.round(Number(n) || 0), 0, 255).toString(16).padStart(2, "0");
    return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
  }
  function rgbToHsv({ r, g, b }) {
    const rn = clamp(r, 0, 255) / 255;
    const gn = clamp(g, 0, 255) / 255;
    const bn = clamp(b, 0, 255) / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const delta = max - min;
    let h = 0;
    if (delta !== 0) {
      if (max === rn) h = (gn - bn) / delta % 6;
      else if (max === gn) h = (bn - rn) / delta + 2;
      else h = (rn - gn) / delta + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : delta / max;
    const v = max;
    return { h, s, v };
  }
  function hsvToRgb({ h, s, v }) {
    const hh = (Number(h) % 360 + 360) % 360;
    const ss = clamp(Number(s) || 0, 0, 1);
    const vv = clamp(Number(v) || 0, 0, 1);
    const c = vv * ss;
    const x = c * (1 - Math.abs(hh / 60 % 2 - 1));
    const m = vv - c;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (hh < 60) [r1, g1, b1] = [c, x, 0];
    else if (hh < 120) [r1, g1, b1] = [x, c, 0];
    else if (hh < 180) [r1, g1, b1] = [0, c, x];
    else if (hh < 240) [r1, g1, b1] = [0, x, c];
    else if (hh < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    return {
      r: Math.round((r1 + m) * 255),
      g: Math.round((g1 + m) * 255),
      b: Math.round((b1 + m) * 255)
    };
  }
  function getRelativeLuminance({ r, g, b }) {
    const convert = (channel) => {
      const s = clamp(channel, 0, 255) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * convert(r) + 0.7152 * convert(g) + 0.0722 * convert(b);
  }
  function getContrastRatio(hexA, hexB) {
    const lumA = getRelativeLuminance(hexToRgb(hexA));
    const lumB = getRelativeLuminance(hexToRgb(hexB));
    const lighter = Math.max(lumA, lumB);
    const darker = Math.min(lumA, lumB);
    return (lighter + 0.05) / (darker + 0.05);
  }
  function getAccessibleOnAccentColor(hex) {
    const whiteContrast = getContrastRatio(hex, "#ffffff");
    const darkContrast = getContrastRatio(hex, "#0b0d12");
    return darkContrast > whiteContrast ? "#0b0d12" : "#ffffff";
  }
  function buildAccentTokens(hex) {
    const normalized = normalizeHex(hex) || DEFAULT_ACCENT_HEX;
    const rgb = hexToRgb(normalized);
    const onAccent = getAccessibleOnAccentColor(normalized);
    return {
      hex: normalized,
      rgbString: `${rgb.r}, ${rgb.g}, ${rgb.b}`,
      soft: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.18)`,
      border: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.48)`,
      glow: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.34)`,
      ring: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.42)`,
      onAccent
    };
  }
  function applyThemeTokens(hostEl, { accentColor, performanceMode = false, reducedMotion = false } = {}) {
    if (!hostEl?.style?.setProperty) return buildAccentTokens(accentColor);
    const tokens = buildAccentTokens(accentColor);
    hostEl.style.setProperty("--ta-accent", tokens.hex);
    hostEl.style.setProperty("--ta-accent-rgb", tokens.rgbString);
    hostEl.style.setProperty("--ta-accent-soft", tokens.soft);
    hostEl.style.setProperty("--ta-accent-border", tokens.border);
    hostEl.style.setProperty("--ta-accent-glow", tokens.glow);
    hostEl.style.setProperty("--ta-accent-ring", tokens.ring);
    hostEl.style.setProperty("--ta-on-accent", tokens.onAccent);
    if (performanceMode) hostEl.setAttribute?.("data-performance-mode", "true");
    else hostEl.removeAttribute?.("data-performance-mode");
    if (reducedMotion) hostEl.setAttribute?.("data-reduced-motion", "true");
    else hostEl.removeAttribute?.("data-reduced-motion");
    return tokens;
  }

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
    svg.setAttribute("stroke-width", "1.85");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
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
    shieldCheck: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z", "m9 12 2 2 4-4"],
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
    reset: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"],
    palette: [
      "M12 22a10 10 0 1 1 10-10c0 2.5-2 4-4 4h-1.8a1.8 1.8 0 0 0-1.3 3.1c.6.6.6 1.7-.2 2.3A9.8 9.8 0 0 1 12 22z",
      "M7.5 10.5h.01",
      "M10.5 7.5h.01",
      "M14.5 7.5h.01"
    ],
    sliders: ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3", "M2 14h4", "M10 8h4", "M18 16h4"],
    server: ["M4 4h16v6H4z", "M4 14h16v6H4z", "M8 7h.01", "M8 17h.01"],
    activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
    chevronDown: ["m6 9 6 6 6-6"]
  };
  function createToggleRow({ id, title, subtitle, checked, disabled = false, tooltip = "", onChange }) {
    const input = el("input", {
      id,
      type: "checkbox",
      role: "switch",
      "aria-checked": String(Boolean(checked)),
      disabled: disabled ? "disabled" : null,
      onChange: (event) => {
        const next = Boolean(event.target.checked);
        input.setAttribute("aria-checked", String(next));
        onChange?.(next);
      }
    });
    input.checked = Boolean(checked);
    const row = el(
      "div",
      {
        className: disabled ? "ta-row is-disabled" : "ta-row",
        title: tooltip || null
      },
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
  function createInputRow({
    id,
    label,
    type = "text",
    placeholder = "",
    value = "",
    disabled = false,
    tooltip = "",
    onCommit,
    toggleReveal = false
  }) {
    const input = el("input", {
      id,
      className: toggleReveal ? "ta-input has-action" : "ta-input",
      type,
      placeholder,
      value,
      disabled: disabled ? "disabled" : null,
      spellcheck: "false",
      autocomplete: "off",
      title: tooltip || null,
      onInput: (event) => onCommit?.(event.target.value),
      onChange: (event) => onCommit?.(event.target.value)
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
          "aria-label": "Show or hide API key",
          "aria-pressed": "false",
          onClick: () => {
            revealed = !revealed;
            input.type = revealed ? "text" : "password";
            revealBtn.setAttribute("aria-pressed", String(revealed));
            revealBtn.replaceChildren(createIcon(revealed ? ICONS.eyeOff : ICONS.eye, { size: 14 }));
          }
        },
        createIcon(ICONS.eye, { size: 14 })
      );
    }
    const row = el(
      "div",
      { className: disabled ? "ta-field-row is-disabled" : "ta-field-row" },
      el("label", { className: "ta-field-label", for: id }, label),
      el("div", { className: "ta-input-wrap" }, input, revealBtn)
    );
    return { row, input };
  }
  function createSectionLabel(text) {
    return el("div", { className: "ta-section-label" }, text);
  }
  function createExtensionSlot(slotId) {
    const container = el("div", {
      className: "ta-extension-slot",
      dataset: { slot: slotId },
      hidden: "hidden"
    });
    return {
      id: slotId,
      element: container,
      mount(node) {
        if (!node) return;
        container.replaceChildren(node);
        container.hidden = false;
      },
      clear() {
        container.replaceChildren();
        container.hidden = true;
      }
    };
  }

  // src/ui/colorPicker.js
  function createColorPicker({ initialColor = DEFAULT_ACCENT_HEX, onPreview, onSave, onCancel, onReset }) {
    let savedHex = normalizeHex(initialColor) || DEFAULT_ACCENT_HEX;
    let hsv = rgbToHsv(hexToRgb(savedHex));
    let isOpen = false;
    let draggingSv = false;
    const currentHex = () => rgbToHex(hsvToRgb(hsv));
    const triggerSwatch = el("span", { className: "ta-accent-swatch", "aria-hidden": "true" });
    const triggerHexLabel = el("span", { className: "ta-accent-hex" }, savedHex.toUpperCase());
    const triggerBtn = el(
      "button",
      {
        type: "button",
        id: "ta-accent-trigger",
        className: "ta-accent-trigger",
        "aria-expanded": "false",
        "aria-controls": "ta-color-picker-drawer",
        title: "Accent color customization",
        onClick: () => setOpen(!isOpen)
      },
      triggerSwatch,
      triggerHexLabel,
      createIcon(ICONS.chevronDown, { size: 13, className: "ta-accent-chevron" })
    );
    const triggerRow = el(
      "div",
      { className: "ta-row" },
      el(
        "div",
        { className: "ta-row-text" },
        el("label", { className: "ta-row-title", for: "ta-accent-trigger" }, "Accent Color"),
        el("span", { className: "ta-row-sub" }, "Personalize controls without affecting video")
      ),
      triggerBtn
    );
    const svThumb = el("span", { className: "ta-cp-sv-thumb", "aria-hidden": "true" });
    const svField = el(
      "div",
      {
        className: "ta-cp-sv",
        tabindex: "0",
        role: "slider",
        "aria-label": "Saturation and brightness",
        "aria-valuetext": ""
      },
      el("div", { className: "ta-cp-sv-white" }),
      el("div", { className: "ta-cp-sv-black" }),
      svThumb
    );
    const updateSvFromPointer = (event) => {
      const rect = svField.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      hsv.s = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      hsv.v = clamp(1 - (event.clientY - rect.top) / rect.height, 0, 1);
      syncControls({ emitPreview: true });
    };
    svField.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      draggingSv = true;
      svField.setPointerCapture(event.pointerId);
      updateSvFromPointer(event);
    });
    svField.addEventListener("pointermove", (event) => {
      if (!draggingSv) return;
      updateSvFromPointer(event);
    });
    const endSvDrag = (event) => {
      if (!draggingSv) return;
      draggingSv = false;
      if (svField.hasPointerCapture(event.pointerId)) {
        svField.releasePointerCapture(event.pointerId);
      }
    };
    svField.addEventListener("pointerup", endSvDrag);
    svField.addEventListener("pointercancel", endSvDrag);
    svField.addEventListener("keydown", (event) => {
      const step = event.shiftKey ? 0.1 : 0.03;
      if (event.key === "ArrowLeft") hsv.s = clamp(hsv.s - step, 0, 1);
      else if (event.key === "ArrowRight") hsv.s = clamp(hsv.s + step, 0, 1);
      else if (event.key === "ArrowUp") hsv.v = clamp(hsv.v + step, 0, 1);
      else if (event.key === "ArrowDown") hsv.v = clamp(hsv.v - step, 0, 1);
      else return;
      event.preventDefault();
      syncControls({ emitPreview: true });
    });
    const hueInput = el("input", {
      id: "ta-cp-hue",
      type: "range",
      className: "ta-cp-slider ta-cp-hue",
      min: "0",
      max: "360",
      step: "1",
      "aria-label": "Hue",
      onInput: (event) => {
        hsv.h = clamp(Number(event.target.value) || 0, 0, 360);
        syncControls({ emitPreview: true });
      }
    });
    const rgbControls = ["r", "g", "b"].map((channel) => {
      const label = channel.toUpperCase();
      const range = el("input", {
        type: "range",
        className: "ta-cp-slider ta-cp-rgb-range",
        min: "0",
        max: "255",
        step: "1",
        "aria-label": `${label} value`,
        onInput: (event) => {
          const rgb = hsvToRgb(hsv);
          rgb[channel] = clamp(Number(event.target.value) || 0, 0, 255);
          hsv = rgbToHsv(rgb);
          syncControls({ emitPreview: true });
        }
      });
      const num = el("input", {
        type: "number",
        className: "ta-cp-num",
        min: "0",
        max: "255",
        step: "1",
        "aria-label": `${label} numeric input`,
        onInput: (event) => {
          const parsed = Number(event.target.value);
          if (!Number.isFinite(parsed)) return;
          const rgb = hsvToRgb(hsv);
          rgb[channel] = clamp(Math.round(parsed), 0, 255);
          hsv = rgbToHsv(rgb);
          syncControls({ emitPreview: true, skipNumeric: channel });
        }
      });
      const row = el(
        "div",
        { className: "ta-cp-rgb-row" },
        el("span", { className: "ta-cp-rgb-label" }, label),
        range,
        num
      );
      return { channel, range, num, row };
    });
    const hexInput = el("input", {
      id: "ta-cp-hex",
      type: "text",
      className: "ta-input ta-cp-hex-input",
      maxlength: "7",
      spellcheck: "false",
      autocomplete: "off",
      "aria-label": "HEX color code",
      placeholder: "#0A84FF",
      onInput: (event) => {
        const valid = normalizeHex(event.target.value);
        hexInput.classList.toggle("is-invalid", Boolean(event.target.value.trim()) && !valid);
        if (valid) {
          hsv = rgbToHsv(hexToRgb(valid));
          syncControls({ emitPreview: true, skipHex: true });
        }
      }
    });
    const previewChip = el("span", { className: "ta-cp-preview-chip" }, "Preview");
    const presetBtns = ACCENT_PRESETS.map((preset) => {
      const dot = el("span", { className: "ta-cp-preset-dot" });
      if (dot?.style) dot.style.background = preset.hex;
      return el(
        "button",
        {
          type: "button",
          className: "ta-cp-preset",
          title: `${preset.label} (${preset.hex.toUpperCase()})`,
          "aria-label": `Preset ${preset.label}`,
          dataset: { hex: preset.hex },
          onClick: () => {
            hsv = rgbToHsv(hexToRgb(preset.hex));
            hexInput.classList.remove("is-invalid");
            syncControls({ emitPreview: true });
          }
        },
        dot
      );
    });
    const saveBtn = el(
      "button",
      {
        type: "button",
        className: "ta-btn ta-btn-primary",
        onClick: () => {
          savedHex = currentHex();
          syncControls({ emitPreview: false });
          onSave?.(savedHex);
          setOpen(false);
        }
      },
      "Save Color"
    );
    const cancelBtn = el(
      "button",
      {
        type: "button",
        className: "ta-btn",
        onClick: () => {
          hsv = rgbToHsv(hexToRgb(savedHex));
          hexInput.classList.remove("is-invalid");
          syncControls({ emitPreview: true });
          onCancel?.(savedHex);
          setOpen(false);
        }
      },
      "Cancel"
    );
    const resetBtn = el(
      "button",
      {
        type: "button",
        className: "ta-btn ta-cp-reset-btn",
        onClick: () => {
          hsv = rgbToHsv(hexToRgb(DEFAULT_ACCENT_HEX));
          savedHex = DEFAULT_ACCENT_HEX;
          hexInput.classList.remove("is-invalid");
          syncControls({ emitPreview: false });
          onReset?.(DEFAULT_ACCENT_HEX);
        }
      },
      "Reset to Default"
    );
    const drawer = el(
      "div",
      {
        id: "ta-color-picker-drawer",
        className: "ta-cp-drawer",
        hidden: "hidden"
      },
      svField,
      el(
        "div",
        { className: "ta-cp-hue-row" },
        el("label", { className: "ta-cp-mini-label", for: "ta-cp-hue" }, "Hue"),
        hueInput
      ),
      el("div", { className: "ta-cp-rgb-list" }, ...rgbControls.map((c) => c.row)),
      el(
        "div",
        { className: "ta-cp-hex-row" },
        el("label", { className: "ta-cp-mini-label", for: "ta-cp-hex" }, "HEX"),
        hexInput,
        previewChip
      ),
      el("div", { className: "ta-cp-presets", role: "group", "aria-label": "Color presets" }, ...presetBtns),
      el("div", { className: "ta-cp-actions" }, saveBtn, cancelBtn, resetBtn)
    );
    const root = el("div", { className: "ta-cp-container" }, triggerRow, drawer);
    function syncControls({ emitPreview = false, skipHex = false, skipNumeric = null } = {}) {
      const hex = currentHex();
      const rgb = hsvToRgb(hsv);
      const pureHueHex = rgbToHex(hsvToRgb({ h: hsv.h, s: 1, v: 1 }));
      svField.style.backgroundColor = pureHueHex;
      svThumb.style.left = `${(hsv.s * 100).toFixed(2)}%`;
      svThumb.style.top = `${((1 - hsv.v) * 100).toFixed(2)}%`;
      svThumb.style.backgroundColor = hex;
      svField.setAttribute("aria-valuetext", `Saturation ${Math.round(hsv.s * 100)}%, Brightness ${Math.round(hsv.v * 100)}%`);
      hueInput.value = String(Math.round(hsv.h));
      for (const ctrl of rgbControls) {
        ctrl.range.value = String(rgb[ctrl.channel]);
        if (skipNumeric !== ctrl.channel) {
          ctrl.num.value = String(rgb[ctrl.channel]);
        }
      }
      if (!skipHex) {
        hexInput.value = hex.toUpperCase();
        hexInput.classList.remove("is-invalid");
      }
      triggerSwatch.style.backgroundColor = isOpen ? hex : savedHex;
      triggerHexLabel.textContent = (isOpen ? hex : savedHex).toUpperCase();
      previewChip.style.backgroundColor = hex;
      for (const btn of presetBtns) {
        btn.classList.toggle("is-active", btn.dataset.hex === hex);
      }
      if (emitPreview) {
        onPreview?.(hex);
      }
    }
    function setOpen(nextOpen) {
      isOpen = Boolean(nextOpen);
      drawer.hidden = !isOpen;
      root.classList.toggle("is-open", isOpen);
      triggerBtn.setAttribute("aria-expanded", String(isOpen));
      if (!isOpen) {
        hsv = rgbToHsv(hexToRgb(savedHex));
        onCancel?.(savedHex);
      }
      syncControls({ emitPreview: false });
    }
    function setSavedColor(hex) {
      const normalized = normalizeHex(hex) || DEFAULT_ACCENT_HEX;
      savedHex = normalized;
      if (!isOpen) {
        hsv = rgbToHsv(hexToRgb(savedHex));
      }
      syncControls({ emitPreview: false });
    }
    syncControls({ emitPreview: false });
    return {
      root,
      triggerBtn,
      drawer,
      isOpen: () => isOpen,
      setOpen,
      setSavedColor
    };
  }

  // src/ui/LiquidGlassUI.js
  var HOST_ID = "twitch-adblock-ui-host";
  var QUALITY_OPTIONS = ["chunked", "1080p60", "720p60", "480p30", "160p30", "auto"];
  function formatStageLabel(activeStage, interceptionMode) {
    switch (activeStage) {
      case "stage-1-proxy":
        return "Proxy Active";
      case "stage-2-clean-master":
        return "Clean Candidate";
      case "stage-3-strict":
        return "Strict Filter";
      case "ad-blocking-gap":
        return "Ad Slot Gap";
      case "safe-fallback":
        return "Safe Fallback";
      default:
        if (interceptionMode === "restricted-main-thread-only") return "Restricted";
        if (interceptionMode === "unavailable") return "Unavailable";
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
          if (this.refs.colorPicker?.isOpen?.()) {
            this.refs.colorPicker.setOpen(false);
            this.refs.colorPicker.triggerBtn?.focus?.();
            return;
          }
          this.#setOpen(false);
          this.refs.pill?.focus?.();
        }
      };
    }
    mount() {
      if (typeof document === "undefined") return;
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
          { className: "ta-brand" },
          el("div", { className: "ta-brand-mark" }, createIcon(ICONS.shieldCheck, { size: 16 })),
          el(
            "div",
            { className: "ta-title-group" },
            el(
              "div",
              { className: "ta-title-line" },
              el("span", { className: "ta-title" }, "Twitch Adblock"),
              el("span", { className: "ta-version-pill" }, `v${this.bridge.version}`)
            ),
            el(
              "span",
              { className: "ta-subtitle" },
              "PlugPlayStudio \xB7 ",
              el(
                "a",
                {
                  className: "ta-support-link",
                  href: "https://buymeacoffee.com/giginotv",
                  target: "_blank",
                  rel: "noopener noreferrer",
                  dataset: { taSafeLink: "1" },
                  "aria-label": "Buy Me a Coffee \u2013 Support PlugPlayStudio"
                },
                createIcon(
                  [
                    "M17 8h1a4 4 0 0 1 0 8h-1",
                    "M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z",
                    "M6 2v2",
                    "M10 2v2",
                    "M14 2v2"
                  ],
                  { size: 11, className: "ta-support-icon" }
                ),
                "Buy Me a Coffee"
              )
            )
          )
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
      const sessionBlockedValue = el("span", { style: "opacity:0.65;font-size:11px;margin-left:5px;" }, "\xB7 0 sess.");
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
            el("div", { className: "ta-metric-value" }, blockedValue, sessionBlockedValue)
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
        subtitle: "Strip safe leading/trailing ad segments & tracking",
        checked: initial.config.strictMode,
        onChange: (val) => this.bridge.updateConfig({ strictMode: val })
      });
      const playbackCard = el(
        "div",
        { className: "ta-card" },
        qualityLockToggle.row,
        qualityRow,
        allow2kToggle.row,
        strictModeToggle.row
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
        el("span", {}, "Debug-Logs kopieren")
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
      const colorPicker = createColorPicker({
        initialColor: initial.config.accentColor || DEFAULT_ACCENT_HEX,
        onPreview: (hex) => applyThemeTokens(this.host, {
          accentColor: hex,
          performanceMode: this.bridge.getState().config.performanceMode,
          reducedMotion: this.bridge.getState().config.reducedMotion
        }),
        onSave: (hex) => this.bridge.updateConfig({ accentColor: hex }),
        onCancel: (savedHex) => applyThemeTokens(this.host, {
          accentColor: savedHex,
          performanceMode: this.bridge.getState().config.performanceMode,
          reducedMotion: this.bridge.getState().config.reducedMotion
        }),
        onReset: (defaultHex) => this.bridge.updateConfig({ accentColor: defaultHex })
      });
      const performanceModeToggle = createToggleRow({
        id: "ta-performance-mode",
        title: "Performance Mode",
        subtitle: "Disable blur effects for lower GPU usage",
        checked: initial.config.performanceMode,
        onChange: (val) => this.bridge.updateConfig({ performanceMode: val })
      });
      const reducedMotionToggle = createToggleRow({
        id: "ta-reduced-motion",
        title: "Reduced Motion",
        subtitle: "Disable UI transitions and spring animations",
        checked: initial.config.reducedMotion,
        onChange: (val) => this.bridge.updateConfig({ reducedMotion: val })
      });
      const appearanceCard = el(
        "div",
        { className: "ta-card" },
        colorPicker.root,
        performanceModeToggle.row,
        reducedMotionToggle.row
      );
      const extensionSlots = {
        streamContinuity: createExtensionSlot("stream-continuity"),
        watchdogSafeMode: createExtensionSlot("watchdog-safe-mode"),
        qualityLockDiagnostics: createExtensionSlot("quality-lock-diagnostics")
      };
      const panel = el(
        "section",
        { className: "ta-panel", role: "dialog", "aria-label": "Twitch Adblock Settings" },
        header,
        el(
          "div",
          { className: "ta-scroll" },
          telemetryCard,
          masterCard,
          extensionSlots.streamContinuity.element,
          extensionSlots.watchdogSafeMode.element,
          createSectionLabel("Appearance"),
          appearanceCard,
          createSectionLabel("Playback & Quality"),
          playbackCard,
          extensionSlots.qualityLockDiagnostics.element,
          createSectionLabel("Manifest Proxy"),
          proxyCard,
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
        sessionBlockedValue,
        enabledInput: enabledToggle.input,
        useProxyInput: useProxyToggle.input,
        proxyUrlInput: proxyUrlInput.input,
        proxyApiKeyInput: proxyApiKeyInput.input,
        qualityLockInput: qualityLockToggle.input,
        qualityButtons,
        allow2kInput: allow2kToggle.input,
        strictModeInput: strictModeToggle.input,
        debugInput: debugToggle.input,
        performanceModeInput: performanceModeToggle.input,
        reducedMotionInput: reducedMotionToggle.input,
        colorPicker,
        extensionSlots,
        copyLogsBtn
      };
      this.extensionSlots = extensionSlots;
      applyThemeTokens(this.host, {
        accentColor: initial.config.accentColor,
        performanceMode: initial.config.performanceMode,
        reducedMotion: initial.config.reducedMotion
      });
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
    formatDiagnosticsSnapshot(state, cosmeticStats) {
      const status = state?.status || {};
      const candidateRejections = Array.isArray(status.lastCleanMasterCandidateRejections) ? status.lastCleanMasterCandidateRejections : [];
      const diag = cosmeticStats?.diagnostics || {};
      const protectedByCategory = cosmeticStats?.protectedByCategory || {
        self: diag.protectedSelfSkipped ?? 0,
        ancestor: diag.protectedAncestorSkipped ?? 0,
        descendant: diag.protectedDescendantSkipped ?? 0
      };
      const snapshot = {
        architecture: status.architecture ?? null,
        cleanMaster: {
          outcome: status.lastCleanMasterOutcome ?? null,
          rejectionReason: status.lastCleanMasterRejectionReason ?? null,
          candidateRejections,
          attempts: status.cleanMasterAttemptsCount ?? 0,
          acquired: status.cleanMasterAcquiredCount ?? 0,
          verified: status.cleanMasterVerifiedCount ?? 0,
          returned: status.cleanMasterReturnedCount ?? 0,
          delivered: status.cleanMasterDeliveredCount ?? 0,
          rejectedAfterAcquire: status.cleanMasterRejectedAfterAcquireCount ?? 0,
          preRollSwaps: status.cleanMasterPreRollSwapsCount ?? 0,
          adaptiveSwaps: status.cleanMasterAdaptiveSwapsCount ?? 0,
          midRollDelivered: status.midRollCleanMediaDeliveredCount ?? 0,
          lastMidRollReason: status.lastMidRollCleanMediaReason ?? null,
          lastMidRollMismatchCounts: status.lastMidRollMismatchCounts ?? null,
          lastAdaptiveSwapDetail: status.lastAdaptiveSwapDetail ?? null,
          contaminated: status.cleanMasterContaminatedCount ?? 0,
          lastProfileId: status.lastCleanMasterProfileId ?? null,
          preferredQuality: status.preferredQuality ?? "chunked",
          bestAcquiredResolution: status.bestAcquiredResolution ?? null,
          bestAcquiredLabel: status.bestAcquiredLabel ?? null,
          isDowngradedQuality: Boolean(status.isDowngradedQuality),
          decodedResolution: status.decodedResolution ?? null,
          qualityRestoreState: status.qualityRestoreState ?? "idle",
          qualityRestoredCount: status.qualityRestoredCount ?? 0,
          qualityRestoreAttemptsCount: status.qualityRestoreAttemptsCount ?? 0,
          skipped: status.cleanMasterSkippedCount ?? 0,
          lastSkipReason: status.lastCleanMasterSkipReason ?? null
        },
        playback: {
          activeStage: status.activeStage ?? "idle",
          isAdActive: Boolean(status.isAdActive),
          secondaryAdActive: Boolean(status.secondaryAdActive),
          activeAdContextsCount: status.activeAdContextsCount ?? 0,
          pbpScenario: status.pbpScenario ?? "none",
          pbpScenarioARecoveryPhase: status.pbpScenarioARecoveryPhase ?? "idle",
          pbpMutedCount: status.pbpMutedCount ?? 0,
          pbpCollapsedCount: status.pbpCollapsedCount ?? 0,
          handoffPhase: status.handoffPhase ?? "idle",
          lastTimelineGapSeconds: status.lastTimelineGapSeconds ?? 0,
          masterAcquired: Boolean(status.channelMasterAcquired),
          liveTimelineEstablished: Boolean(status.channelTimelineEstablished),
          safeFallbacksTriggered: status.safeFallbacksTriggered ?? 0,
          liveContentRestoredCount: status.liveContentRestoredCount ?? 0,
          playlistsModifiedCount: status.playlistsModifiedCount ?? 0,
          adSegmentsModifiedCount: status.adSegmentsModifiedCount ?? 0,
          recoveryState: status.recoveryState ?? "idle",
          playbackOutcome: status.playbackOutcome ?? "unknown",
          watchdogSafeMode: {
            state: status.watchdogState ?? "normal",
            trigger: status.watchdogTrigger ?? null,
            safeModeActive: Boolean(status.safeModeActive),
            safeModeReason: status.safeModeReason ?? null,
            safeModeContextCount: status.safeModeContextCount ?? 0,
            safeModeTransitionsCount: status.safeModeTransitionsCount ?? 0,
            safeModeExitsCount: status.safeModeExitsCount ?? 0,
            recoveryConflictsPreventedCount: status.recoveryConflictsPreventedCount ?? 0,
            lastPauseOrigin: status.lastPauseOrigin ?? null,
            lastRecoveryOwner: status.lastRecoveryOwner ?? null,
            lastRecoveryAction: status.lastRecoveryAction ?? null,
            lastRecoveryOutcome: status.lastRecoveryOutcome ?? null
          }
        },
        hooks: status.hookDiagnostics ? {
          masterFetch: status.hookDiagnostics.masterFetch ?? 0,
          masterXhr: status.hookDiagnostics.masterXhr ?? 0,
          masterWorker: status.hookDiagnostics.masterWorker ?? 0,
          mediaFetch: status.hookDiagnostics.mediaFetch ?? 0,
          mediaXhr: status.hookDiagnostics.mediaXhr ?? 0,
          mediaWorker: status.hookDiagnostics.mediaWorker ?? 0,
          redirectedMaster: status.hookDiagnostics.redirectedMaster ?? 0,
          masterProxyMessages: status.hookDiagnostics.masterProxyMessages ?? 0
        } : null,
        cosmetic: cosmeticStats ? {
          enabled: cosmeticStats.enabled ?? null,
          filterInitialized: diag.filterInitialized ?? cosmeticStats.filterInitialized ?? 0,
          observerActive: cosmeticStats.observerActive ?? null,
          styleInjected: cosmeticStats.styleInjected ?? null,
          domScans: diag.domScans ?? 0,
          elementsHiddenCount: cosmeticStats.elementsHiddenCount ?? 0,
          currentlyHiddenCount: cosmeticStats.currentlyHiddenCount ?? 0,
          candidatesDetected: cosmeticStats.candidatesDetected ?? diag.candidateDetected ?? 0,
          protectedRejected: cosmeticStats.protectedRejected ?? diag.protectedElementSkipped ?? 0,
          protectedByCategory,
          markersApplied: cosmeticStats.markersApplied ?? diag.markerApplied ?? 0,
          markersRestored: cosmeticStats.markersRestored ?? diag.markerRestored ?? 0,
          navigationReconciliations: cosmeticStats.navigationReconciliations ?? diag.navigationReconciliation ?? 0,
          cssEffectivenessFailures: cosmeticStats.cssEffectivenessFailures ?? 0
        } : null
      };
      return `[Diagnostics Snapshot]
${JSON.stringify(snapshot, null, 2)}`;
    }
    buildDebugLogExport() {
      const userAgent = globalThis.navigator?.userAgent || "";
      const browser = userAgent.match(/(Firefox|Edg|Chrome|Chromium|Version)\/([\d.]+)/i)?.[0] || "nicht zuverl\xE4ssig ermittelbar";
      const managerInfo = typeof GM_info === "object" && GM_info ? `${GM_info.scriptHandler || GM_info.script?.handler || "Userscript-Manager"} ${GM_info.version || ""}`.trim() : "nicht zuverl\xE4ssig ermittelbar";
      const logsText = this.bridge.exportDiagnosticReport?.({ browser, manager: managerInfo }) || this.bridge.exportLogs() || "No log entries recorded yet.";
      const state = this.bridge.getState?.() ?? null;
      const cosmeticStats = this.bridge.getCosmeticStats?.() ?? null;
      const snapshotText = redactString(this.formatDiagnosticsSnapshot(state, cosmeticStats));
      return `${logsText}

${snapshotText}`;
    }
    async #copyLogs() {
      const text = this.buildDebugLogExport();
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
        const copied = document.execCommand("copy");
        textarea.remove();
        if (!copied) throw new Error("Clipboard fallback did not confirm copying");
        this.#flashCopySuccess();
      }
    }
    #flashCopySuccess() {
      const btn = this.refs.copyLogsBtn;
      btn.classList.add("is-success");
      btn.replaceChildren(createIcon(ICONS.check, { size: 13 }), el("span", {}, "Kopiert!"));
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = setTimeout(() => {
        btn.classList.remove("is-success");
        btn.replaceChildren(createIcon(ICONS.copy, { size: 13 }), el("span", {}, "Debug-Logs kopieren"));
      }, 1800);
    }
    #renderState(state) {
      if (!this.refs.panel) return;
      const { config, status } = state;
      const hasUnplayablePlaylist = status.hasPlayableSegments === false;
      const hasPlaylistError = status.lastPlaylistError === true;
      const hasSecondaryAd = Boolean(status.secondaryAdActive);
      const hasActiveAd = Boolean(status.isAdActive || hasSecondaryAd);
      const isRestrictedIdle = !hasActiveAd && status.activeStage === "idle" && (status.interceptionMode === "restricted-main-thread-only" || status.interceptionMode === "unavailable");
      const isAwaitingStream = !hasActiveAd && !isRestrictedIdle && !hasUnplayablePlaylist && !hasPlaylistError && status.hlsPlaylistsProcessed === 0;
      if (!config.enabled) {
        this.refs.pillDot.dataset.state = "disabled";
      } else if (hasActiveAd || hasUnplayablePlaylist || hasPlaylistError) {
        this.refs.pillDot.dataset.state = "ad";
      } else if (status.proxyStatus === "fallback" || isRestrictedIdle) {
        this.refs.pillDot.dataset.state = "fallback";
      } else {
        this.refs.pillDot.dataset.state = "ok";
      }
      const totalBlocked = status.adBreaksSuppressedCount ?? 0;
      const sessionBlocked = status.sessionAdsBlockedCount ?? 0;
      const detectedCount = status.adBreaksDetectedCount ?? 0;
      const unconfirmedCount = status.adBlockingUnconfirmedCount ?? 0;
      const failedCount = status.adSuppressionFailedCount ?? 0;
      const nextPillCount = String(totalBlocked);
      if (this.refs.pillCount.textContent !== nextPillCount) {
        this.refs.pillCount.textContent = nextPillCount;
      }
      const effectiveStage = status.activeStage === "idle" && hasSecondaryAd ? status.secondaryAdStage || "passthrough" : status.activeStage;
      const nextStageText = effectiveStage === "passthrough" && hasActiveAd ? "Passthrough" : formatStageLabel(effectiveStage, status.interceptionMode);
      if (this.refs.stageValue.textContent !== nextStageText) {
        this.refs.stageValue.textContent = nextStageText;
      }
      this.refs.stageDot.dataset.tone = effectiveStage === "idle" ? isRestrictedIdle ? "warn" : "muted" : effectiveStage === "safe-fallback" || effectiveStage === "ad-blocking-gap" || effectiveStage === "passthrough" && hasActiveAd ? "warn" : effectiveStage === "stage-1-proxy" ? "accent" : "ok";
      const proxyInfo = formatProxyHealth(status.proxyStatus);
      if (this.refs.proxyValue.textContent !== proxyInfo.label) {
        this.refs.proxyValue.textContent = proxyInfo.label;
      }
      this.refs.proxyDot.dataset.tone = proxyInfo.tone;
      const lifecycle = status.adBreakLifecycleState || null;
      let nextAdText = "Live \xB7 No Ads Detected";
      let nextAdTone = "ok";
      if (hasUnplayablePlaylist && effectiveStage !== "ad-blocking-gap") {
        nextAdText = "No Playable Segments";
        nextAdTone = "warn";
      } else if (hasPlaylistError) {
        nextAdText = "Processing Error";
        nextAdTone = "warn";
      } else if (hasSecondaryAd && !status.isAdActive) {
        nextAdText = "Side-Player Ad Active";
        nextAdTone = "warn";
      } else if (status.recoveryState === "pending" || status.pbpScenarioARecoveryPhase === "recovering-main") {
        nextAdText = "Recovering Playback";
        nextAdTone = "warn";
      } else if (lifecycle === "failed-confirmed-ad") {
        nextAdText = "Ad Blocking Failed";
        nextAdTone = "warn";
      } else if (lifecycle === "confirmed-blocked" && status.isAdActive) {
        nextAdText = "Ad Blocked";
        nextAdTone = "ok";
      } else if (effectiveStage === "ad-blocking-gap") {
        nextAdText = "Ad Slot Gap Active";
        nextAdTone = "warn";
      } else if (effectiveStage === "safe-fallback") {
        nextAdText = "Safe Fallback Active";
        nextAdTone = "warn";
      } else if (status.isAdActive) {
        if (effectiveStage === "passthrough") {
          nextAdText = "Ad Blocking Failed";
        } else if (hasSecondaryAd) {
          nextAdText = "Ad Break \xB7 Multi-Player Active";
        } else if (effectiveStage === "stage-1-proxy" || effectiveStage === "stage-2-clean-master" || effectiveStage === "stage-3-strict") {
          nextAdText = "Blocking Ad";
        } else {
          nextAdText = "Ad Detected";
        }
        nextAdTone = "warn";
      } else if (isRestrictedIdle) {
        nextAdText = "Unmonitored";
        nextAdTone = "warn";
      } else if (isAwaitingStream) {
        nextAdText = "Waiting for Stream";
        nextAdTone = "muted";
      } else if (status.recoveryState === "timed-out" || status.recoveryState === "failed") {
        nextAdText = "Recovery Timed Out";
        nextAdTone = "warn";
      } else if (status.adSuppressionOutcome === "unconfirmed") {
        nextAdText = "Blocking Unconfirmed";
        nextAdTone = "warn";
      } else if ((status.liveContentRestoredCount ?? 0) > 0) {
        nextAdText = lifecycle === "confirmed-blocked" ? "Ad Blocked" : "Live Playlist Restored";
        nextAdTone = "ok";
      } else if (status.activeStage === "stage-2-clean-master") {
        nextAdText = "Clean Candidate \xB7 Unverified";
        nextAdTone = "ok";
      }
      if (this.refs.adValue.textContent !== nextAdText) {
        this.refs.adValue.textContent = nextAdText;
      }
      if (this.refs.adDot.dataset.tone !== nextAdTone) {
        this.refs.adDot.dataset.tone = nextAdTone;
      }
      if (this.refs.blockedValue.textContent !== nextPillCount) {
        this.refs.blockedValue.textContent = nextPillCount;
      }
      const nextSessionText = `\xB7 ${sessionBlocked} sess.`;
      if (this.refs.sessionBlockedValue && this.refs.sessionBlockedValue.textContent !== nextSessionText) {
        this.refs.sessionBlockedValue.textContent = nextSessionText;
      }
      const nextBreakdownTitle = `Total: ${totalBlocked} \xB7 Session: ${sessionBlocked} \xB7 Detected: ${detectedCount} \xB7 Unconfirmed: ${unconfirmedCount} \xB7 Failed: ${failedCount}`;
      if (this.refs.blockedValue.parentElement && this.refs.blockedValue.parentElement.title !== nextBreakdownTitle) {
        this.refs.blockedValue.parentElement.title = nextBreakdownTitle;
      }
      const wdSlot = this.extensionSlots?.watchdogSafeMode;
      if (wdSlot) {
        const wdState = status.safeModeActive ? "safe-mode" : status.watchdogState ?? "normal";
        const wdLabel = wdState === "safe-mode" ? `Safe Mode Active${status.safeModeReason ? ` \xB7 ${status.safeModeReason}` : ""}` : wdState === "recovering" ? "Recovery Active" : wdState === "issue-detected" ? "Playback Issue Detected" : wdState === "recovered" ? "Playback Recovered" : null;
        if (wdLabel) {
          if (this._lastWatchdogSlotLabel !== wdLabel) {
            this._lastWatchdogSlotLabel = wdLabel;
            wdSlot.mount(el("div", { className: "ta-section-label", dataset: { watchdogState: wdState } }, wdLabel));
          }
        } else if (this._lastWatchdogSlotLabel) {
          this._lastWatchdogSlotLabel = null;
          wdSlot.clear();
        }
      }
      this.refs.enabledInput.checked = config.enabled;
      this.refs.useProxyInput.checked = config.useProxy;
      this.refs.qualityLockInput.checked = config.qualityForcelock;
      this.refs.allow2kInput.checked = config.allow2kHevc;
      this.refs.strictModeInput.checked = config.strictMode;
      this.refs.debugInput.checked = config.debugLogging;
      if (this.refs.performanceModeInput) {
        this.refs.performanceModeInput.checked = Boolean(config.performanceMode);
        this.refs.performanceModeInput.setAttribute("aria-checked", String(Boolean(config.performanceMode)));
      }
      if (this.refs.reducedMotionInput) {
        this.refs.reducedMotionInput.checked = Boolean(config.reducedMotion);
        this.refs.reducedMotionInput.setAttribute("aria-checked", String(Boolean(config.reducedMotion)));
      }
      if (this.refs.colorPicker && !this.refs.colorPicker.isOpen()) {
        this.refs.colorPicker.setSavedColor(config.accentColor);
        applyThemeTokens(this.host, {
          accentColor: config.accentColor,
          performanceMode: config.performanceMode,
          reducedMotion: config.reducedMotion
        });
      } else if (this.host) {
        if (config.performanceMode) this.host.setAttribute?.("data-performance-mode", "true");
        else this.host.removeAttribute?.("data-performance-mode");
        if (config.reducedMotion) this.host.setAttribute?.("data-reduced-motion", "true");
        else this.host.removeAttribute?.("data-reduced-motion");
      }
      if (this.shadow.activeElement !== this.refs.proxyUrlInput) {
        this.refs.proxyUrlInput.value = config.proxyUrl;
      }
      if (this.shadow.activeElement !== this.refs.proxyApiKeyInput) {
        this.refs.proxyApiKeyInput.value = config.proxyApiKey;
      }
      for (const btn of this.refs.qualityButtons) {
        btn.classList.toggle("is-active", btn.dataset.quality === config.preferredQuality);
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
        const stageLabel = formatStageLabel(status.activeStage, status.interceptionMode);
        const profileSuffix = status.activeProfile ? ` (${status.activeProfile})` : "";
        if (status.activeStage === "safe-fallback") {
          this.refs.toastDot.dataset.tone = "warn";
          this.refs.toastText.textContent = "Ad Blocking Unavailable \xB7 Safe Fallback";
        } else if (status.activeStage === "passthrough") {
          this.refs.toastDot.dataset.tone = "warn";
          this.refs.toastText.textContent = "Ad Break \xB7 Blocking Unavailable";
        } else {
          this.refs.toastDot.dataset.tone = "blocking";
          this.refs.toastText.textContent = stageLabel === "Idle" ? "Modifying Playlist" : `Modifying Playlist \xB7 ${stageLabel}${profileSuffix}`;
        }
        this.#positionToast();
        this.refs.toast.classList.add("is-visible");
      } else if (this.prevIsAdActive) {
        if (this.adToastTimer !== null) {
          clearTimeout(this.adToastTimer);
        }
        this.refs.toastDot.dataset.tone = "clean";
        this.refs.toastText.textContent = "Ad Break Finished \xB7 Clean Playlist";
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

  // src/core/lifecycle.js
  var LifecycleScope = class {
    constructor({ onCleanupError = null } = {}) {
      this.disposers = /* @__PURE__ */ new Set();
      this.closed = false;
      this.onCleanupError = onCleanupError;
    }
    defer(disposer) {
      if (typeof disposer !== "function") return () => {
      };
      let active = true;
      const release = () => {
        if (!active) return;
        active = false;
        this.disposers.delete(release);
        disposer();
      };
      if (this.closed) {
        try {
          release();
        } catch (error) {
          this.#reportCleanupError(error);
        }
      } else {
        this.disposers.add(release);
      }
      return release;
    }
    listen(target, type, listener, options) {
      if (!target?.addEventListener || !target?.removeEventListener) return () => {
      };
      target.addEventListener(type, listener, options);
      return this.defer(() => target.removeEventListener(type, listener, options));
    }
    timeout(callback, delay, timerHost = globalThis) {
      if (this.closed) return null;
      const id = timerHost.setTimeout(() => {
        this.disposers.delete(release);
        if (this.closed) return;
        active = false;
        callback();
      }, delay);
      let active = true;
      const release = this.defer(() => {
        if (active) timerHost.clearTimeout(id);
        active = false;
      });
      return id;
    }
    interval(callback, delay, timerHost = globalThis) {
      if (this.closed) return null;
      const id = timerHost.setInterval(callback, delay);
      this.defer(() => timerHost.clearInterval(id));
      return id;
    }
    observe(observer, target, options) {
      if (!observer || !target) return observer;
      observer.observe(target, options);
      this.defer(() => observer.disconnect());
      return observer;
    }
    ownController(controller = new AbortController()) {
      this.defer(() => {
        if (!controller.signal.aborted) controller.abort(new Error("Lifecycle ended"));
      });
      return controller;
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      const resources = [...this.disposers].reverse();
      this.disposers.clear();
      for (const release of resources) {
        try {
          release();
        } catch (error) {
          this.#reportCleanupError(error);
        }
      }
    }
    #reportCleanupError(error) {
      try {
        this.onCleanupError?.(error);
      } catch {
      }
    }
    get size() {
      return this.disposers.size;
    }
  };

  // src/main.js
  var APP_VERSION = true ? "2.1.1" : "2.1.1";
  var INTERNAL_DEV_VERSION = true ? "2.1.1" : "2.1.1";
  var RELEASE_CHANNEL = true ? "dev" : "dev";
  var BUILD_ID = true ? "aaf01136fe924b12" : "development";
  var activeApplicationRuntimes = /* @__PURE__ */ new WeakMap();
  function detectConflictingInstance(pageWindow, documentRef) {
    try {
      const existingBridge = pageWindow?.__TWITCH_ADBLOCK__;
      if (existingBridge && typeof existingBridge === "object") {
        return `existing bridge (${existingBridge.version || "unknown"})`;
      }
    } catch {
    }
    try {
      if (documentRef?.getElementById?.("twitch-adblock-ui-host")) {
        return "existing UI host (#twitch-adblock-ui-host)";
      }
    } catch {
    }
    return null;
  }
  function isSupportedRuntimeFrame(pageWindow) {
    const hostname = String(pageWindow?.location?.hostname || "").toLowerCase();
    if (hostname === "player.twitch.tv" || hostname === "embed.twitch.tv") return true;
    try {
      return pageWindow?.self === pageWindow?.top;
    } catch {
      return false;
    }
  }
  function createPublicBridge({
    version = APP_VERSION,
    internalVersion = INTERNAL_DEV_VERSION,
    configStore,
    engine
  }) {
    return Object.freeze({
      version,
      internalVersion,
      getStatus: () => ({
        version,
        internalVersion,
        enabled: configStore.get().enabled,
        ...engine.getStatus()
      })
    });
  }
  function createPrivateUIBridge({ version = INTERNAL_DEV_VERSION, configStore, engine, logger, cosmeticFilter = null }) {
    const bridgeListeners = /* @__PURE__ */ new Set();
    const lifecycle = new LifecycleScope({
      onCleanupError: (error) => logger?.warn?.("Lifecycle", `Bridge cleanup failed: ${error?.message || error}`)
    });
    function getState() {
      return {
        version,
        config: configStore.getPrivateConfig(),
        status: engine.getStatus()
      };
    }
    function notifyBridge() {
      const snapshot = getState();
      for (const listener of bridgeListeners) {
        try {
          listener(snapshot);
        } catch {
        }
      }
    }
    lifecycle.defer(configStore.subscribe(notifyBridge));
    lifecycle.defer(engine.subscribeStatus(notifyBridge));
    return Object.freeze({
      version,
      getState,
      updateConfig: (patch) => configStore.update(patch),
      resetConfig: () => {
        const next = configStore.reset();
        engine.resetStats?.();
        return next;
      },
      subscribe: (listener) => {
        bridgeListeners.add(listener);
        return lifecycle.defer(() => bridgeListeners.delete(listener));
      },
      getLogs: () => logger.getEntries(),
      exportLogs: () => logger.exportText(),
      exportDiagnosticReport: ({ browser, manager } = {}) => logger.exportDiagnosticReport({
        version,
        buildId: BUILD_ID,
        browser: browser || "nicht verf\xFCgbar",
        manager: manager || "nicht verf\xFCgbar"
      }),
      clearLogs: () => logger.clear(),
      getCosmeticStats: () => cosmeticFilter?.getStats?.() ?? null,
      destroy: () => {
        bridgeListeners.clear();
        lifecycle.close();
      }
    });
  }
  function createApplicationRuntime({
    pageWindow,
    documentRef = pageWindow?.document,
    configStore,
    logger,
    nativeFetch,
    mountUI = true
  } = {}) {
    if (!pageWindow) throw new TypeError("pageWindow is required");
    const activeRuntime = activeApplicationRuntimes.get(pageWindow);
    if (activeRuntime) return activeRuntime;
    configStore ??= new ConfigStore();
    logger ??= new Logger({ maxEntries: 2e3, maxBytes: 4 * 1024 * 1024, isDebugEnabled: () => configStore.get().debugLogging });
    nativeFetch ??= pageWindow.fetch?.bind(pageWindow);
    if (typeof nativeFetch !== "function") throw new TypeError("pageWindow.fetch is required");
    const lifecycle = new LifecycleScope({
      onCleanupError: (error) => logger?.warn?.("Lifecycle", `Application cleanup failed: ${error?.message || error}`)
    });
    const engine = new AdblockEngine({ configStore, logger, nativeFetch });
    engine.attachDocument(documentRef, lifecycle);
    try {
      const initialChannel = new URL(pageWindow.location?.href || "").pathname.split("/").filter(Boolean)[0];
      if (initialChannel && !["directory", "settings", "videos", "search", "popout", "moderator"].includes(initialChannel.toLowerCase())) {
        engine.setPageChannel?.(initialChannel);
      }
    } catch (error) {
      logger?.debug?.("Lifecycle", `Initial page channel was unavailable: ${error?.message || error}`);
    }
    lifecycle.defer(() => engine.destroy());
    let state = "initializing";
    let qualityLock;
    let cosmeticFilter;
    let bridge;
    let ui;
    try {
      qualityLock = new QualityLock({ logger, documentRef });
      lifecycle.defer(() => qualityLock.destroy());
      cosmeticFilter = new CosmeticAdFilter({ doc: documentRef, win: pageWindow, logger });
      lifecycle.defer(() => cosmeticFilter.destroy());
      const syncConfig = (nextConfig) => {
        qualityLock.setEnabled(nextConfig.enabled && nextConfig.qualityForcelock);
        cosmeticFilter.setEnabled(nextConfig.enabled);
      };
      syncConfig(configStore.get());
      lifecycle.defer(configStore.subscribe(syncConfig));
      const syncAdState = (nextStatus) => {
        cosmeticFilter.setAdBreakActive?.(Boolean(nextStatus?.isAdActive || nextStatus?.secondaryAdActive));
      };
      syncAdState(engine.getStatus());
      lifecycle.defer(engine.subscribeStatus(syncAdState));
      const uninstallHooks = installHooks({ pageWindow, configStore, engine, logger });
      lifecycle.defer(uninstallHooks);
      bridge = createPrivateUIBridge({
        version: INTERNAL_DEV_VERSION,
        configStore,
        engine,
        logger,
        cosmeticFilter
      });
      lifecycle.defer(() => bridge.destroy());
      const publicBridge = createPublicBridge({ version: APP_VERSION, internalVersion: INTERNAL_DEV_VERSION, configStore, engine });
      const previousPublicBridge = Object.getOwnPropertyDescriptor(pageWindow, "__TWITCH_ADBLOCK__");
      Object.defineProperty(pageWindow, "__TWITCH_ADBLOCK__", {
        configurable: true,
        enumerable: previousPublicBridge?.enumerable ?? true,
        writable: true,
        value: publicBridge
      });
      lifecycle.defer(() => {
        if (pageWindow.__TWITCH_ADBLOCK__ !== publicBridge) return;
        if (previousPublicBridge) Object.defineProperty(pageWindow, "__TWITCH_ADBLOCK__", previousPublicBridge);
        else delete pageWindow.__TWITCH_ADBLOCK__;
      });
      ui = mountUI ? mountLiquidGlassUI(bridge) : null;
      if (ui) lifecycle.defer(() => ui.destroy());
      state = "ready";
      const runtime = Object.freeze({
        configStore,
        logger,
        engine,
        qualityLock,
        cosmeticFilter,
        bridge,
        ui,
        getState: () => state,
        destroy: () => {
          if (state === "destroyed") return;
          state = "destroying";
          lifecycle.close();
          state = "destroyed";
          if (activeApplicationRuntimes.get(pageWindow) === runtime) activeApplicationRuntimes.delete(pageWindow);
        }
      });
      activeApplicationRuntimes.set(pageWindow, runtime);
      return runtime;
    } catch (error) {
      state = "failed";
      lifecycle.close();
      throw error;
    }
  }
  function startApplicationRuntime(options = {}) {
    const { pageWindow } = options;
    if (!pageWindow?.addEventListener || !pageWindow?.removeEventListener) {
      throw new TypeError("pageWindow lifecycle events are required");
    }
    let runtime = createApplicationRuntime(options);
    const onPageHide = () => {
      runtime?.destroy();
      runtime = null;
    };
    const onPageShow = (event) => {
      if (!runtime && event?.persisted) runtime = createApplicationRuntime(options);
    };
    pageWindow.addEventListener("pagehide", onPageHide);
    pageWindow.addEventListener("pageshow", onPageShow);
    let disposed = false;
    return Object.freeze({
      getRuntime: () => runtime,
      destroy: () => {
        if (disposed) return;
        disposed = true;
        pageWindow.removeEventListener("pagehide", onPageHide);
        pageWindow.removeEventListener("pageshow", onPageShow);
        runtime?.destroy();
        runtime = null;
      }
    });
  }
  var isBrowserRuntime = typeof window !== "undefined" && typeof document !== "undefined";
  if (isBrowserRuntime) {
    const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    if (isSupportedRuntimeFrame(pageWindow)) {
      const conflict = RELEASE_CHANNEL === "beta" ? detectConflictingInstance(pageWindow, document) : null;
      if (conflict) {
        console.warn(
          `[TwitchAdblock][WARN][Beta] Detected ${conflict}. Aborting v${APP_VERSION} initialization to prevent simultaneous execution. Please disable the regular version (e.g. v2.0.2) before enabling the Beta.`
        );
      } else {
        const application = startApplicationRuntime({ pageWindow, documentRef: document, mountUI: true });
        application.getRuntime()?.logger.info(
          "Core",
          `Twitch Adblock v${APP_VERSION} (${RELEASE_CHANNEL === "beta" ? "public diagnostic beta" : "internal development build"}) core and UI initialized`
        );
      }
    }
  }
})();
