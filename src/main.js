import { ConfigStore } from './core/config.js';
import { Logger } from './core/logger.js';
import { AdblockEngine } from './core/engine.js';
import { QualityLock } from './core/qualityLock.js';
import { installHooks } from './core/hooks.js';
import { mountLiquidGlassUI } from './ui/LiquidGlassUI.js';

const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

const configStore = new ConfigStore();
const logger = new Logger({
  maxEntries: 300,
  isDebugEnabled: () => configStore.get().debugLogging,
});

const nativeFetch = pageWindow.fetch.bind(pageWindow);
const engine = new AdblockEngine({ configStore, logger, nativeFetch });
const qualityLock = new QualityLock({ logger });

const initialConfig = configStore.get();
qualityLock.setEnabled(initialConfig.enabled && initialConfig.qualityForcelock);

configStore.subscribe((nextConfig) => {
  qualityLock.setEnabled(nextConfig.enabled && nextConfig.qualityForcelock);
});

installHooks({ pageWindow, configStore, engine, logger });

// Minimal state bridge for the upcoming UI (Step 3).
const bridgeListeners = new Set();

function notifyBridge() {
  const snapshot = getBridgeState();
  for (const listener of bridgeListeners) {
    try {
      listener(snapshot);
    } catch {
      // Isolate UI listener errors
    }
  }
}

function getBridgeState() {
  return {
    version: '2.0.0',
    config: configStore.get(),
    status: engine.getStatus(),
  };
}

configStore.subscribe(notifyBridge);
engine.subscribeStatus(notifyBridge);

pageWindow.__TWITCH_ADBLOCK__ = Object.freeze({
  version: '2.0.0',
  getState: getBridgeState,
  updateConfig: (patch) => configStore.update(patch),
  resetConfig: () => configStore.reset(),
  subscribe: (listener) => {
    bridgeListeners.add(listener);
    return () => bridgeListeners.delete(listener);
  },
  getLogs: () => logger.getEntries(),
  exportLogs: () => logger.exportText(),
  clearLogs: () => logger.clear(),
});

mountLiquidGlassUI(pageWindow.__TWITCH_ADBLOCK__);

logger.info('Core', 'Twitch Adblock v2.0.0 core and UI initialized');
