const STORAGE_KEY = 'twitch_adblock_v2_config';
const SECRET_STORAGE_KEY = 'twitch_adblock_v2_secrets';
const STATS_STORAGE_KEY = 'twitch_adblock_v2_stats';
const STATS_LOCK_NAME = 'twitch_adblock_v2_stats_lock';
const STATS_BROADCAST_CHANNEL = 'twitch_adblock_v2_stats_sync';
const STATS_SCHEMA_VERSION = 2;
const MAX_PERSISTED_CONFIRMED_IDS = 200;
const MAX_TAB_COUNTERS = 64;
const METRIC_KEYS = Object.freeze(['d', 'p', 's', 'u', 'f']);
const MONOTONIC_METRICS = Object.freeze(['d', 'p', 'u', 'f']);

function createTabId(nowMs = Date.now()) {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Math.max(0, Math.floor(nowMs)).toString(36).padStart(9, '0');
  return `t_${ts}_${rand}`;
}

function parseTabOrder(tabId) {
  const m = typeof tabId === 'string' ? tabId.match(/^t_([0-9a-z]+)_/) : null;
  if (m) {
    const parsed = parseInt(m[1], 36);
    if (Number.isFinite(parsed) && parsed >= 0) return { ts: parsed, id: tabId };
  }
  return { ts: 0, id: String(tabId || '') };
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

const DEFAULT_STATS = Object.freeze({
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
  compactedWatermark: null,
});

function sanitizeConfirmedIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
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
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return trimmed;
}

function sanitizeSuppressedEvents(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = sanitizeEventKey(k);
    if (!key) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[key] = {
        s: v.s === 0 ? 0 : 1,
        r: Math.max(1, toNonNegIntVal(v.r) || 1),
        t: toNonNegIntVal(v.t),
      };
    } else if (v === 0 || v === 1) {
      out[key] = { s: v, r: 1, t: 0 };
    }
  }
  return out;
}

function sanitizeTabCounters(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [tabId, vals] of Object.entries(raw)) {
    if (!tabId || tabId.length > 64 || !vals || typeof vals !== 'object' || Array.isArray(vals)) continue;
    out[tabId] = {
      d: toNonNegIntVal(vals.d),
      p: toNonNegIntVal(vals.p),
      s: toNonNegIntVal(vals.s),
      u: toNonNegIntVal(vals.u),
      f: toNonNegIntVal(vals.f),
    };
  }
  return out;
}

function sanitizeWatermark(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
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
  return Object.entries(suppressedEvents)
    .filter(([, rec]) => rec && rec.s === 1)
    .map(([k]) => k);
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
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = sanitizeEventKey(k);
    if (!key) continue;
    out[key] = toNonNegIntVal(v);
  }
  return out;
}

function sanitizeMetricWatermarks(raw) {
  const out = emptyMetricWatermarks();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const mk of MONOTONIC_METRICS) {
    out[mk] = sanitizeWatermark(raw[mk]);
  }
  return out;
}

function sanitizeTabWatermark(raw) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 64);
  if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id.trim()) return raw.id.trim().slice(0, 64);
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
    totals[mk] += map && typeof map === 'object' ? Object.keys(map).length : 0;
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
    d: { ...(metricEvents.d || {}) },
    p: { ...(metricEvents.p || {}) },
    u: { ...(metricEvents.u || {}) },
    f: { ...(metricEvents.f || {}) },
  };
  const nextMetricWm = {
    d: metricWatermarks?.d ? { ...metricWatermarks.d } : null,
    p: metricWatermarks?.p ? { ...metricWatermarks.p } : null,
    u: metricWatermarks?.u ? { ...metricWatermarks.u } : null,
    f: metricWatermarks?.f ? { ...metricWatermarks.f } : null,
  };
  const nextTabs = {};
  for (const [tid, vals] of Object.entries(tabCounters)) nextTabs[tid] = { ...vals };
  let nextWm = compactedWatermark ? { ...compactedWatermark } : null;
  let nextTabWm = sanitizeTabWatermark(tabCompactedWatermark);

  // Bound suppressedEvents to MAX_PERSISTED_CONFIRMED_IDS by folding oldest (t, key) entries into baseCounts.s.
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

  // Bound each monotonic metric event map to MAX_PERSISTED_CONFIRMED_IDS by folding oldest (t, key) entries.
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

  // Bound tabCounters to MAX_TAB_COUNTERS by folding oldest ordered tabs into baseCounts
  // and advancing tabCompactedWatermark so stale snapshots never re-add folded tabs.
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
    compactedWatermark: nextWm,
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
  lastUpdatedAt,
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
    compactedWatermark: compacted.compactedWatermark,
  };
}

function sanitizeStats(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const lastUpdatedAt = toNonNegIntVal(src.lastUpdatedAt);
  const resetGeneration = toNonNegIntVal(src.resetGeneration);
  const scalarCounts = {
    d: toNonNegIntVal(src.adBreaksDetectedCount),
    p: toNonNegIntVal(src.adBreaksProcessedCount),
    s: toNonNegIntVal(src.adBreaksSuppressedCount),
    u: toNonNegIntVal(src.adBlockingUnconfirmedCount),
    f: toNonNegIntVal(src.adSuppressionFailedCount),
  };

  const hasStructuredCrdt = Boolean(src.baseCounts && typeof src.baseCounts === 'object' && !Array.isArray(src.baseCounts));
  const rawConfirmedIds = sanitizeConfirmedIds(src.confirmedAdBreakIds);

  if (hasStructuredCrdt) {
    const baseCounts = {
      d: toNonNegIntVal(src.baseCounts.d),
      p: toNonNegIntVal(src.baseCounts.p),
      s: toNonNegIntVal(src.baseCounts.s),
      u: toNonNegIntVal(src.baseCounts.u),
      f: toNonNegIntVal(src.baseCounts.f),
    };
    const suppressedEvents = sanitizeSuppressedEvents(src.suppressedEvents);
    const metricEvents = {
      d: sanitizeMetricMap(src.metricEvents?.d, lastUpdatedAt),
      p: sanitizeMetricMap(src.metricEvents?.p, lastUpdatedAt),
      u: sanitizeMetricMap(src.metricEvents?.u, lastUpdatedAt),
      f: sanitizeMetricMap(src.metricEvents?.f, lastUpdatedAt),
    };
    const metricWatermarks = sanitizeMetricWatermarks(src.metricWatermarks);
    const tabCounters = sanitizeTabCounters(src.tabCounters);
    const tabCompactedWatermark = sanitizeTabWatermark(src.tabCompactedWatermark);
    const compactedWatermark = sanitizeWatermark(src.compactedWatermark);
    return buildStatsObject({
      baseCounts,
      suppressedEvents,
      metricEvents,
      metricWatermarks,
      tabCounters,
      tabCompactedWatermark,
      compactedWatermark,
      resetGeneration,
      lastUpdatedAt,
    });
  }

  // Legacy v1 or pre-CRDT v2 synthesis:
  const suppressedEvents = {};
  for (const id of rawConfirmedIds) {
    suppressedEvents[id] = { s: 1, r: 1, t: lastUpdatedAt };
  }
  const baseCounts = {
    d: scalarCounts.d,
    p: scalarCounts.p,
    s: Math.max(0, scalarCounts.s - rawConfirmedIds.length),
    u: scalarCounts.u,
    f: scalarCounts.f,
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
    lastUpdatedAt,
  });
}

export function mergeStats(currentRaw, incomingRaw) {
  const current = sanitizeStats(currentRaw);
  const incoming = sanitizeStats(incomingRaw);
  if (incoming.resetGeneration > current.resetGeneration) {
    return incoming;
  }
  if (current.resetGeneration > incoming.resetGeneration) {
    return current;
  }

  const mergedWm = compareWatermark(current.compactedWatermark, incoming.compactedWatermark) >= 0
    ? current.compactedWatermark
    : incoming.compactedWatermark;

  const mergedMetricWm = emptyMetricWatermarks();
  for (const mk of MONOTONIC_METRICS) {
    mergedMetricWm[mk] = compareWatermark(current.metricWatermarks[mk], incoming.metricWatermarks[mk]) >= 0
      ? current.metricWatermarks[mk]
      : incoming.metricWatermarks[mk];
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
    f: Math.max(current.baseCounts.f, incoming.baseCounts.f),
  };

  // LWW-Element-Set merge for suppressedEvents (confirm + refute tombstones), respecting watermark.
  const suppressedEvents = {};
  const allSupKeys = new Set([
    ...Object.keys(current.suppressedEvents),
    ...Object.keys(incoming.suppressedEvents),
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

  // Full idempotent union for monotonic metric event maps (NEVER truncated before compactState!).
  const metricEvents = emptyMetricEvents();
  for (const mk of MONOTONIC_METRICS) {
    const allKeys = new Set([
      ...Object.keys(current.metricEvents[mk]),
      ...Object.keys(incoming.metricEvents[mk]),
    ]);
    for (const key of allKeys) {
      const a = current.metricEvents[mk][key];
      const b = incoming.metricEvents[mk][key];
      const ts = a !== undefined && b !== undefined ? Math.max(a, b) : (a !== undefined ? a : b);
      if (mergedMetricWm[mk] && compareWatermark({ t: ts, k: key }, mergedMetricWm[mk]) <= 0) {
        continue;
      }
      metricEvents[mk][key] = ts;
    }
  }

  // Conflict-free G-Counter merge across distinct tabs, ignoring already-compacted tabs <= mergedTabWm.
  const tabCounters = {};
  const allTabIds = new Set([
    ...Object.keys(current.tabCounters),
    ...Object.keys(incoming.tabCounters),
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
      f: Math.max(a.f, b.f),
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
    lastUpdatedAt: Math.max(current.lastUpdatedAt, incoming.lastUpdatedAt),
  });
}

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  proxyUrl: '',
  useProxy: false,
  qualityForcelock: true,
  preferredQuality: 'chunked',
  allow2kHevc: true,
  strictMode: true,
  noBackupMode: 'strict',
  autoMuteAds: false,
  debugLogging: false,
  accentColor: '#0a84ff',
  performanceMode: false,
  reducedMotion: false,
  pillRight: 20,
  pillBottom: 20,
  hasProxyApiKey: false,
});

function validateAccentColor(rawColor) {
  if (typeof rawColor !== 'string') return DEFAULT_CONFIG.accentColor;
  const trimmed = rawColor.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^[0-9a-f]{6}$/.test(trimmed)) return `#${trimmed}`;
  return DEFAULT_CONFIG.accentColor;
}

/**
 * Validates and normalizes an optional custom proxy base URL.
 * Rejects non-HTTP(S) protocols and URLs containing embedded credentials.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function validateProxyUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return '';
  }
}

function sanitizePublicConfig(raw, hasProxyApiKey = false, { migrateLegacyNoBackup = false } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};

  const normalizeBool = (key) =>
    typeof source[key] === 'boolean' ? source[key] : DEFAULT_CONFIG[key];

  const normalizeStr = (key) =>
    typeof source[key] === 'string' ? source[key].trim() : DEFAULT_CONFIG[key];

  const normalizeCoord = (key) =>
    typeof source[key] === 'number' && Number.isFinite(source[key])
      ? Math.max(12, Math.round(source[key]))
      : DEFAULT_CONFIG[key];

  const normalizedProxyUrl = validateProxyUrl(source.proxyUrl);

  // ADR-001 (Phase 07): Migrate persisted legacy 'mute-keep' storage to 'stream-continuity'
  // on load while preserving explicit runtime 'mute-keep' passthrough mode without audio muting.
  const normalizedNoBackupMode =
    source.noBackupMode === 'stream-continuity'
      ? 'stream-continuity'
      : source.noBackupMode === 'mute-keep'
        ? (migrateLegacyNoBackup ? 'stream-continuity' : 'mute-keep')
        : DEFAULT_CONFIG.noBackupMode;

  const normalizedAutoMuteAds =
    normalizedNoBackupMode === 'stream-continuity' || normalizedNoBackupMode === 'mute-keep'
      ? false
      : normalizeBool('autoMuteAds');

  return {
    enabled: normalizeBool('enabled'),
    proxyUrl: normalizedProxyUrl,
    useProxy: normalizeBool('useProxy'),
    qualityForcelock: normalizeBool('qualityForcelock'),
    preferredQuality: normalizeStr('preferredQuality') || DEFAULT_CONFIG.preferredQuality,
    allow2kHevc: normalizeBool('allow2kHevc'),
    strictMode: normalizeBool('strictMode'),
    noBackupMode: normalizedNoBackupMode,
    autoMuteAds: normalizedAutoMuteAds,
    debugLogging: normalizeBool('debugLogging'),
    accentColor: validateAccentColor(source.accentColor),
    performanceMode: normalizeBool('performanceMode'),
    reducedMotion: normalizeBool('reducedMotion'),
    pillRight: normalizeCoord('pillRight'),
    pillBottom: normalizeCoord('pillBottom'),
    hasProxyApiKey: Boolean(hasProxyApiKey),
  };
}

function parseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Reactive configuration store backed by GM_getValue/GM_setValue with localStorage fallback.
 * Sensitive credentials (proxyApiKey) are isolated from public config snapshots and never
 * persisted to localStorage.
 */
export class ConfigStore {
  /**
   * @param {object} [storageAdapter] Optional dependency injection for testing
   */
  constructor(storageAdapter = {}) {
    this.gmGetValue =
      typeof storageAdapter.gmGetValue === 'function'
        ? storageAdapter.gmGetValue
        : typeof GM_getValue === 'function'
          ? GM_getValue
          : null;
    this.gmSetValue =
      typeof storageAdapter.gmSetValue === 'function'
        ? storageAdapter.gmSetValue
        : typeof GM_setValue === 'function'
          ? GM_setValue
          : null;
    this.gmAddValueChangeListener =
      typeof storageAdapter.gmAddValueChangeListener === 'function'
        ? storageAdapter.gmAddValueChangeListener
        : typeof GM_addValueChangeListener === 'function'
          ? GM_addValueChangeListener
          : null;
    this.gmRemoveValueChangeListener =
      typeof storageAdapter.gmRemoveValueChangeListener === 'function'
        ? storageAdapter.gmRemoveValueChangeListener
        : typeof GM_removeValueChangeListener === 'function'
          ? GM_removeValueChangeListener
          : null;
    this.localStorageRef =
      storageAdapter.localStorage !== undefined
        ? storageAdapter.localStorage
        : globalThis.localStorage ?? null;

    this.listeners = new Set();
    this.statsListeners = new Set();
    this.tabId = (typeof storageAdapter.tabId === 'string' && storageAdapter.tabId.trim())
      ? storageAdapter.tabId.trim().slice(0, 64)
      : createTabId();
    this.secrets = { proxyApiKey: '' };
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
    this._storageWin = storageAdapter.window !== undefined ? storageAdapter.window : globalThis.window ?? null;
    this.#bindStorageSync(this._storageWin);
    this.#bindGmStatsSync();
    this.#bindBroadcastChannel();
  }

  #notifyStatsSubscribers(statsObj) {
    for (const listener of this.statsListeners) {
      try {
        listener({ ...statsObj, confirmedAdBreakIds: [...statsObj.confirmedAdBreakIds] });
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  #emitBroadcast(statsObj) {
    if (!this._broadcastChannel) return;
    try {
      this._broadcastChannel.postMessage({ senderTabId: this.tabId, payload: statsObj });
    } catch {
      // Ignore closed/unsupported BroadcastChannel
    }
  }

  #applyIncomingStats(incomingRaw) {
    if (!incomingRaw || typeof incomingRaw !== 'object') return null;
    const current = this.getStats();
    const merged = mergeStats(current, incomingRaw);
    const mergedWithLocal = this._lastLocalCommittedStats
      ? mergeStats(merged, this._lastLocalCommittedStats)
      : merged;
    const serialized = JSON.stringify(mergedWithLocal);
    if (serialized === this._lastStatsSerialized) return null;
    this._lastStatsSerialized = serialized;
    if (incomingRaw.resetGeneration > (this._lastLocalCommittedStats?.resetGeneration ?? -1)) {
      this._lastLocalCommittedStats = mergedWithLocal;
    }
    if (this._lastLocalCommittedStats &&
        JSON.stringify(merged) !== serialized &&
        mergedWithLocal.resetGeneration >= merged.resetGeneration) {
      this.#writeRaw(STATS_STORAGE_KEY, serialized, true);
      this.#emitBroadcast(mergedWithLocal);
    }
    this.#notifyStatsSubscribers(mergedWithLocal);
    return mergedWithLocal;
  }

  #scheduleLockedReconcile(committedSnapshot) {
    if (!this.hasStatsStorage()) return;
    this._lastLocalCommittedStats = this._lastLocalCommittedStats
      ? mergeStats(this._lastLocalCommittedStats, committedSnapshot)
      : committedSnapshot;
    const locks = typeof navigator !== 'undefined' ? navigator?.locks : null;
    if (!locks || typeof locks.request !== 'function') return;
    if (this._reconcileQueued) return;
    this._reconcileQueued = true;
    const run = () => {
      this._reconcileQueued = false;
      const local = this._lastLocalCommittedStats;
      if (!local) return undefined;
      return locks.request(STATS_LOCK_NAME, { mode: 'exclusive' }, () => {
        const stored = this.getStats();
        const latestLocal = this._lastLocalCommittedStats || local;
        const merged = mergeStats(stored, latestLocal);
        const storedStr = JSON.stringify(stored);
        const mergedStr = JSON.stringify(merged);
        if (mergedStr !== storedStr) {
          this._lastStatsSerialized = mergedStr;
          this.#writeRaw(STATS_STORAGE_KEY, mergedStr, true);
          this.#emitBroadcast(merged);
          // Only notify subscribers if the merged state differs from our own latest local commit
          // (avoids regressing an already-advanced in-memory status with an older queued commit).
          if (mergedStr !== JSON.stringify(latestLocal)) {
            this.#notifyStatsSubscribers(merged);
          }
        }
      });
    };
    const nextTask = this._pendingLockReconcile
      .then(run, run)
      .catch(() => {
        // Web Locks unsupported or aborted in restricted context; sync write already persisted.
      })
      .finally(() => {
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
    if (!this._useBroadcastChannel || !this._storageWin || typeof BroadcastChannel !== 'function') return;
    try {
      const ch = new BroadcastChannel(STATS_BROADCAST_CHANNEL);
      ch.onmessage = (event) => {
        const data = event?.data;
        if (!data || data.senderTabId === this.tabId || !data.payload) return;
        this.#applyIncomingStats(data.payload);
      };
      if (typeof ch.unref === 'function') ch.unref();
      this._broadcastChannel = ch;
    } catch {
      this._broadcastChannel = null;
    }
  }

  #bindStorageSync(win) {
    if (!win || typeof win.addEventListener !== 'function') return;
    const onStorage = (event) => {
      if (!event || (event.key !== null && event.key !== STATS_STORAGE_KEY)) return;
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
      win.addEventListener('storage', onStorage);
      win.addEventListener('pagehide', onPageHide);
      this._storageSyncCleanup = () => {
        try { win.removeEventListener?.('storage', onStorage); } catch { /* ignore */ }
        try { win.removeEventListener?.('pagehide', onPageHide); } catch { /* ignore */ }
        this._storageSyncCleanup = null;
      };
    } catch {
      // Ignore restricted window environments
    }
  }

  destroy() {
    this._storageSyncCleanup?.();
    if (this._gmStatsListenerId !== null && this.gmRemoveValueChangeListener) {
      try { this.gmRemoveValueChangeListener(this._gmStatsListenerId); } catch { /* ignore */ }
      this._gmStatsListenerId = null;
    }
    if (this._broadcastChannel) {
      try { this._broadcastChannel.close(); } catch { /* ignore */ }
      this._broadcastChannel = null;
    }
    this._reconcileQueued = false;
    this._pendingLockReconcile = Promise.resolve();
    this._lastLocalCommittedStats = null;
    this.listeners.clear();
    this.statsListeners.clear();
  }

  hasPrivateStorage() {
    return typeof this.gmGetValue === 'function' && typeof this.gmSetValue === 'function';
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
      // Ignore storage quota or sandboxed iframe errors
    }
  }

  #load() {
    const rawPublicObj = parseJsonObject(this.#readRaw(STORAGE_KEY, true));
    const rawSecretObj = parseJsonObject(this.#readRaw(SECRET_STORAGE_KEY, false));

    let proxyApiKey =
      typeof rawSecretObj?.proxyApiKey === 'string' ? rawSecretObj.proxyApiKey.trim() : '';

    // Migrate legacy proxyApiKey or legacy persisted 'mute-keep' mode on load.
    const legacyKey =
      typeof rawPublicObj?.proxyApiKey === 'string' ? rawPublicObj.proxyApiKey.trim() : '';
    const legacyMuteKeep = rawPublicObj?.noBackupMode === 'mute-keep';
    if (legacyKey || legacyMuteKeep) {
      if (legacyKey && !proxyApiKey) {
        proxyApiKey = legacyKey;
      }
      if (legacyKey && this.hasPrivateStorage()) {
        this.#writeRaw(SECRET_STORAGE_KEY, JSON.stringify({ proxyApiKey }), false);
      }
      const scrubbed = sanitizePublicConfig(rawPublicObj, Boolean(proxyApiKey), {
        migrateLegacyNoBackup: true,
      });
      this.#writeRaw(STORAGE_KEY, JSON.stringify(scrubbed), true);
    }

    this.secrets = { proxyApiKey };
    return sanitizePublicConfig(rawPublicObj, Boolean(proxyApiKey), {
      migrateLegacyNoBackup: true,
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
      proxyApiKey: this.secrets.proxyApiKey,
    };
  }

  update(patch) {
    const nextPatch = patch && typeof patch === 'object' ? patch : {};
    let secretChanged = false;

    if (typeof nextPatch.proxyApiKey === 'string') {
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
    // Never store proxyApiKey in public storage or localStorage.
    if (publicChanged) this.#writeRaw(STORAGE_KEY, JSON.stringify(next), true);

    for (const listener of this.listeners) {
      try {
        listener({ ...next });
      } catch {
        // Isolate subscriber errors
      }
    }

    return { ...next };
  }

  reset() {
    this.secrets = { proxyApiKey: '' };
    if (this.hasPrivateStorage()) {
      this.#writeRaw(SECRET_STORAGE_KEY, JSON.stringify(this.secrets), false);
    }
    this.resetStats();
    return this.update({ ...DEFAULT_CONFIG, proxyApiKey: '' });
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
    // Strictly advance event timestamp past compacted watermark so valid new events
    // (even with identical wall-clock ms or alphabetically earlier keys) are NEVER dropped.
    const supMinTs = current.compactedWatermark ? current.compactedWatermark.t + 1 : 0;
    const metricMinTs = MONOTONIC_METRICS.includes(metric) && current.metricWatermarks[metric]
      ? current.metricWatermarks[metric].t + 1
      : 0;
    const eventTs = Math.max(wallNow, supMinTs, metricMinTs);

    const nextBase = { ...current.baseCounts };
    const nextSuppressed = { ...current.suppressedEvents };
    const nextMetric = {
      d: { ...current.metricEvents.d },
      p: { ...current.metricEvents.p },
      u: { ...current.metricEvents.u },
      f: { ...current.metricEvents.f },
    };
    const nextTabs = {};
    for (const [tid, vals] of Object.entries(current.tabCounters)) nextTabs[tid] = { ...vals };
    const cleanKey = sanitizeEventKey(eventKey);

    // If this tab's ID was already compacted into baseCounts, rotate to a fresh ordered tabId
    // so the new increment lands cleanly without double-counting or loss.
    if (!cleanKey && current.tabCompactedWatermark && compareTabOrder(this.tabId, current.tabCompactedWatermark) <= 0) {
      const wmOrder = parseTabOrder(current.tabCompactedWatermark);
      this.tabId = createTabId(Math.max(wallNow, wmOrder.ts + 1));
    }

    if (metric === 's') {
      if (cleanKey) {
        const prev = nextSuppressed[cleanKey];
        if (state === 0) {
          if (prev && prev.s === 0) return current;
          if (!prev && wasConfirmed && nextBase.s > 0) {
            // Key was already compacted into baseCounts.s; decrement base once and write tombstone.
            nextBase.s = Math.max(0, nextBase.s - 1);
          } else if (!prev && !wasConfirmed) {
            return current;
          }
          nextSuppressed[cleanKey] = { s: 0, r: (prev?.r || (wasConfirmed ? 1 : 0)) + 1, t: eventTs };
        } else {
          if (prev) return current; // Already confirmed or refuted — never double-count or resurrect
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
      lastUpdatedAt: eventTs,
    });
    const serialized = JSON.stringify(next);
    if (serialized === this._lastStatsSerialized) return next;
    this._lastStatsSerialized = serialized;
    this.#writeRaw(STATS_STORAGE_KEY, serialized, true);
    this.#emitBroadcast(next);
    this.#scheduleLockedReconcile(next);
    return next;
  }

  saveStats(statsPatch, { mode = 'merge' } = {}) {
    const current = this.getStats();
    const patch = statsPatch && typeof statsPatch === 'object' ? statsPatch : {};
    const now = Number.isFinite(Number(patch.lastUpdatedAt)) && Number(patch.lastUpdatedAt) >= 0
      ? Math.floor(Number(patch.lastUpdatedAt))
      : Date.now();
    // Sanitize patch standalone (never clone current's CRDT maps onto patch) so concurrent
    // distinct event sets merge cleanly without losing updates or double-counting.
    const candidate = sanitizeStats({ ...patch, lastUpdatedAt: now });
    const next = mode === 'replace'
      ? candidate
      : mergeStats(current, candidate);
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
      lastUpdatedAt: Date.now(),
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
}
