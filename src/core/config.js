const STORAGE_KEY = 'twitch_adblock_v2_config';
const SECRET_STORAGE_KEY = 'twitch_adblock_v2_secrets';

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
    this.localStorageRef =
      storageAdapter.localStorage !== undefined
        ? storageAdapter.localStorage
        : globalThis.localStorage ?? null;

    this.listeners = new Set();
    this.secrets = { proxyApiKey: '' };
    this.state = this.#load();
  }

  hasPrivateStorage() {
    return typeof this.gmGetValue === 'function' && typeof this.gmSetValue === 'function';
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
    return this.update({ ...DEFAULT_CONFIG, proxyApiKey: '' });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
