import { ConfigStore } from './core/config.js';
import { Logger } from './core/logger.js';
import { AdblockEngine } from './core/engine.js';
import { QualityLock } from './core/qualityLock.js';
import { installHooks } from './core/hooks.js';
import { CosmeticAdFilter } from './core/cosmeticFilter.js';
import { mountLiquidGlassUI } from './ui/LiquidGlassUI.js';
import { LifecycleScope } from './core/lifecycle.js';

const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '2.1.1';
const INTERNAL_DEV_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '2.1.1';
const RELEASE_CHANNEL = typeof __RELEASE_CHANNEL__ === 'string' ? __RELEASE_CHANNEL__ : 'dev';
const BUILD_ID = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'development';
const activeApplicationRuntimes = new WeakMap();

function detectConflictingInstance(pageWindow, documentRef) {
  try {
    const existingBridge = pageWindow?.__TWITCH_ADBLOCK__;
    if (existingBridge && typeof existingBridge === 'object') {
      return `existing bridge (${existingBridge.version || 'unknown'})`;
    }
  } catch {
    // Ignore restricted property access
  }
  try {
    if (documentRef?.getElementById?.('twitch-adblock-ui-host')) {
      return 'existing UI host (#twitch-adblock-ui-host)';
    }
  } catch {
    // Ignore restricted DOM access
  }
  return null;
}

/** Limit automatic Twitch page hooks to the main document and supported embed players. */
export function isSupportedRuntimeFrame(pageWindow) {
  const hostname = String(pageWindow?.location?.hostname || '').toLowerCase();
  if (hostname === 'player.twitch.tv' || hostname === 'embed.twitch.tv') return true;
  try {
    return pageWindow?.self === pageWindow?.top;
  } catch {
    return false;
  }
}

/**
 * Creates a strictly read-only, secret-free public status bridge for pageWindow.
 */
export function createPublicBridge({
  version = APP_VERSION,
  internalVersion = INTERNAL_DEV_VERSION,
  configStore,
  engine,
}) {
  return Object.freeze({
    version,
    internalVersion,
    getStatus: () => ({
      version,
      internalVersion,
      enabled: configStore.get().enabled,
      ...engine.getStatus(),
    }),
  });
}

/**
 * Creates the private internal UI bridge confined to the userscript closure.
 */
export function createPrivateUIBridge({ version = INTERNAL_DEV_VERSION, configStore, engine, logger, cosmeticFilter = null }) {
  const bridgeListeners = new Set();
  const lifecycle = new LifecycleScope({
    onCleanupError: (error) => logger?.warn?.('Lifecycle', `Bridge cleanup failed: ${error?.message || error}`),
  });

  function getState() {
    return {
      version,
      config: configStore.getPrivateConfig(),
      status: engine.getStatus(),
    };
  }

  function notifyBridge() {
    const snapshot = getState();
    for (const listener of bridgeListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate UI listener errors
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
      browser: browser || 'nicht verfügbar',
      manager: manager || 'nicht verfügbar',
    }),
    clearLogs: () => logger.clear(),
    getCosmeticStats: () => cosmeticFilter?.getStats?.() ?? null,
    destroy: () => {
      bridgeListeners.clear();
      lifecycle.close();
    },
  });
}

/** Creates the application components and returns one idempotent teardown handle. */
export function createApplicationRuntime({
  pageWindow,
  documentRef = pageWindow?.document,
  configStore,
  logger,
  nativeFetch,
  mountUI = true,
} = {}) {
  if (!pageWindow) throw new TypeError('pageWindow is required');
  const activeRuntime = activeApplicationRuntimes.get(pageWindow);
  if (activeRuntime) return activeRuntime;
  configStore ??= new ConfigStore();
  logger ??= new Logger({ maxEntries: 2000, maxBytes: 4 * 1024 * 1024, isDebugEnabled: () => configStore.get().debugLogging });
  nativeFetch ??= pageWindow.fetch?.bind(pageWindow);
  if (typeof nativeFetch !== 'function') throw new TypeError('pageWindow.fetch is required');
  const lifecycle = new LifecycleScope({
    onCleanupError: (error) => logger?.warn?.('Lifecycle', `Application cleanup failed: ${error?.message || error}`),
  });
  const engine = new AdblockEngine({ configStore, logger, nativeFetch });
  engine.attachDocument(documentRef, lifecycle);
    try {
      const initialChannel = new URL(pageWindow.location?.href || '').pathname.split('/').filter(Boolean)[0];
      if (initialChannel && !['directory', 'settings', 'videos', 'search', 'popout', 'moderator'].includes(initialChannel.toLowerCase())) {
        engine.setPageChannel?.(initialChannel);
      }
    } catch (error) {
      logger?.debug?.('Lifecycle', `Initial page channel was unavailable: ${error?.message || error}`);
    }
  lifecycle.defer(() => engine.destroy());
  let state = 'initializing';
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
      version: INTERNAL_DEV_VERSION, configStore, engine, logger, cosmeticFilter,
    });
    lifecycle.defer(() => bridge.destroy());
    const publicBridge = createPublicBridge({ version: APP_VERSION, internalVersion: INTERNAL_DEV_VERSION, configStore, engine });
    const previousPublicBridge = Object.getOwnPropertyDescriptor(pageWindow, '__TWITCH_ADBLOCK__');
    Object.defineProperty(pageWindow, '__TWITCH_ADBLOCK__', {
      configurable: true,
      enumerable: previousPublicBridge?.enumerable ?? true,
      writable: true,
      value: publicBridge,
    });
    lifecycle.defer(() => {
      if (pageWindow.__TWITCH_ADBLOCK__ !== publicBridge) return;
      if (previousPublicBridge) Object.defineProperty(pageWindow, '__TWITCH_ADBLOCK__', previousPublicBridge);
      else delete pageWindow.__TWITCH_ADBLOCK__;
    });
    ui = mountUI ? mountLiquidGlassUI(bridge) : null;
    if (ui) lifecycle.defer(() => ui.destroy());
    state = 'ready';
    const runtime = Object.freeze({
      configStore, logger, engine, qualityLock, cosmeticFilter, bridge, ui,
      getState: () => state,
      destroy: () => {
        if (state === 'destroyed') return;
        state = 'destroying';
        lifecycle.close();
        state = 'destroyed';
        if (activeApplicationRuntimes.get(pageWindow) === runtime) activeApplicationRuntimes.delete(pageWindow);
      },
    });
    activeApplicationRuntimes.set(pageWindow, runtime);
    return runtime;
  } catch (error) {
    state = 'failed';
    lifecycle.close();
    throw error;
  }
}

/** Binds runtime teardown/recreation to the page's bfcache-aware lifecycle. */
export function startApplicationRuntime(options = {}) {
  const { pageWindow } = options;
  if (!pageWindow?.addEventListener || !pageWindow?.removeEventListener) {
    throw new TypeError('pageWindow lifecycle events are required');
  }
  let runtime = createApplicationRuntime(options);
  const onPageHide = () => {
    runtime?.destroy();
    runtime = null;
  };
  const onPageShow = (event) => {
    if (!runtime && event?.persisted) runtime = createApplicationRuntime(options);
  };
  pageWindow.addEventListener('pagehide', onPageHide);
  pageWindow.addEventListener('pageshow', onPageShow);
  let disposed = false;
  return Object.freeze({
    getRuntime: () => runtime,
    destroy: () => {
      if (disposed) return;
      disposed = true;
      pageWindow.removeEventListener('pagehide', onPageHide);
      pageWindow.removeEventListener('pageshow', onPageShow);
      runtime?.destroy();
      runtime = null;
    },
  });
}

const isBrowserRuntime =
  typeof window !== 'undefined' && typeof document !== 'undefined';

if (isBrowserRuntime) {
  const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (isSupportedRuntimeFrame(pageWindow)) {
    const conflict = RELEASE_CHANNEL === 'beta' ? detectConflictingInstance(pageWindow, document) : null;
    if (conflict) {
      console.warn(
        `[TwitchAdblock][WARN][Beta] Detected ${conflict}. Aborting v${APP_VERSION} initialization to prevent simultaneous execution. Please disable the regular version (e.g. v2.0.2) before enabling the Beta.`
      );
    } else {
      const application = startApplicationRuntime({ pageWindow, documentRef: document, mountUI: true });
      application.getRuntime()?.logger.info(
        'Core',
        `Twitch Adblock v${APP_VERSION} (${RELEASE_CHANNEL === 'beta' ? 'public diagnostic beta' : 'internal development build'}) core and UI initialized`
      );
    }
  }
}
