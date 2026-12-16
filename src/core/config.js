const STORAGE_KEY = 'twitch_adblock_v2_config';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  proxyUrl: '',
  proxyApiKey: '',
  useProxy: false,
  qualityForcelock: true,
  preferredQuality: 'chunked',
  allow2kHevc: true,
  strictMode: true,
  noBackupMode: 'strict',
  autoMuteAds: false,
  debugLogging: false,
  pillRight: 20,
  pillBottom: 20,
});

function hasGmStorage() {
  return typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
}

function readRawStorage() {
  if (hasGmStorage()) {
    try {
      return GM_getValue(STORAGE_KEY, null);
    } catch {
      // Fall through to localStorage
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
      // Fall through to localStorage
    }
  }

  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, serialized);
  } catch {
    // Ignore storage quota or sandboxed iframe errors
  }
}

function sanitizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};

  const normalizeBool = (key) =>
    typeof source[key] === 'boolean' ? source[key] : DEFAULT_CONFIG[key];

  const normalizeStr = (key) =>
    typeof source[key] === 'string' ? source[key].trim() : DEFAULT_CONFIG[key];

  const normalizeCoord = (key) =>
    typeof source[key] === 'number' && Number.isFinite(source[key])
      ? Math.max(12, Math.round(source[key]))
      : DEFAULT_CONFIG[key];

  const normalizedProxyUrl = normalizeStr('proxyUrl').replace(/\/+$/, '');

  const normalizedNoBackupMode =
    source.noBackupMode === 'mute-keep' ? 'mute-keep' : DEFAULT_CONFIG.noBackupMode;

  return {
    enabled: normalizeBool('enabled'),
    proxyUrl: normalizedProxyUrl,
    proxyApiKey: normalizeStr('proxyApiKey'),
    useProxy: normalizeBool('useProxy'),
    qualityForcelock: normalizeBool('qualityForcelock'),
    preferredQuality: normalizeStr('preferredQuality') || DEFAULT_CONFIG.preferredQuality,
    allow2kHevc: normalizeBool('allow2kHevc'),
    strictMode: normalizeBool('strictMode'),
    noBackupMode: normalizedNoBackupMode,
    autoMuteAds: normalizeBool('autoMuteAds'),
    debugLogging: normalizeBool('debugLogging'),
    pillRight: normalizeCoord('pillRight'),
    pillBottom: normalizeCoord('pillBottom'),
  };
}

/**
 * Reactive configuration store backed by GM_getValue/GM_setValue with localStorage fallback.
 */
export class ConfigStore {
  constructor() {
    this.listeners = new Set();
    this.state = this.#load();
  }

  #load() {
    const raw = readRawStorage();
    if (!raw) {
      return { ...DEFAULT_CONFIG };
    }

    if (typeof raw === 'string') {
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
        // Isolate subscriber errors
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
}
