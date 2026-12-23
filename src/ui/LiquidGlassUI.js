import { LIQUID_GLASS_STYLES } from './styles.js';
import { redactString } from '../core/logger.js';
import { DEFAULT_ACCENT_HEX, applyThemeTokens } from './theme.js';
import { createColorPicker } from './colorPicker.js';
import {
  ICONS,
  createExtensionSlot,
  createIcon,
  createInputRow,
  createSectionLabel,
  createToggleRow,
  el,
} from './components.js';

const HOST_ID = 'twitch-adblock-ui-host';
const QUALITY_OPTIONS = ['chunked', '1080p60', '720p60', '480p30', '160p30', 'auto'];

function formatStageLabel(activeStage, interceptionMode) {
  switch (activeStage) {
    case 'stage-1-proxy':
      return 'Proxy Active';
    case 'stage-2-clean-master':
      return 'Clean Candidate';
    case 'stage-3-strict':
      return 'Strict Filter';
    case 'ad-blocking-gap':
      return 'Ad Slot Gap';
    case 'safe-fallback':
      return 'Safe Fallback';
    default:
      if (interceptionMode === 'restricted-main-thread-only') return 'Restricted';
      if (interceptionMode === 'unavailable') return 'Unavailable';
      return 'Idle';
  }
}

function formatProxyHealth(proxyStatus) {
  switch (proxyStatus) {
    case 'ok':
      return { label: 'Connected', tone: 'ok' };
    case 'fallback':
      return { label: 'Fallback', tone: 'warn' };
    default:
      return { label: 'Disabled', tone: 'muted' };
  }
}

export class LiquidGlassUI {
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

    // Store bound handler references so add/removeEventListener are strictly symmetrical.
    this.onFullscreenChange = () => {
      this.#syncMountParent();
      if (this.refs.toast?.classList.contains('is-visible')) {
        this.#positionToast();
      }
    };
    this.onResize = () => {
      if (this.refs.toast?.classList.contains('is-visible')) {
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
      if (event.key === 'Escape' && this.isOpen) {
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
    if (typeof document === 'undefined') return;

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
      document.addEventListener('DOMContentLoaded', attach, { once: true });
    }
  }

  destroy({ removeHost = true } = {}) {
    if (typeof document !== 'undefined') {
      if (this.pendingDomAttach) {
        document.removeEventListener('DOMContentLoaded', this.pendingDomAttach);
        this.pendingDomAttach = null;
      }
      if (this.globalListenersBound) {
        document.removeEventListener('keydown', this.onKeyDown);
        document.removeEventListener('fullscreenchange', this.onFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', this.onFullscreenChange);
        window.removeEventListener('resize', this.onResize);
        window.visualViewport?.removeEventListener('resize', this.onResize);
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
      // A raw <video> cannot visibly host child DOM overlays; use its parent if possible.
      return fsEl.tagName === 'VIDEO' ? fsEl.parentElement || document.body : fsEl;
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
    document.addEventListener('keydown', this.onKeyDown);
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', this.onFullscreenChange);
    window.addEventListener('resize', this.onResize);
    window.visualViewport?.addEventListener('resize', this.onResize);
    this.globalListenersBound = true;
  }

  #getViewportSize() {
    const vv = window.visualViewport;
    return {
      width: vv?.width || window.innerWidth,
      height: vv?.height || window.innerHeight,
    };
  }

  #clampPillPosition(right, bottom) {
    const { width, height } = this.#getViewportSize();
    const maxRight = Math.max(12, width - 140);
    const maxBottom = Math.max(12, height - 60);
    return {
      right: Math.min(Math.max(12, Math.round(right)), maxRight),
      bottom: Math.min(Math.max(12, Math.round(bottom)), maxBottom),
    };
  }

  #updatePanelMaxHeight(bottomOffset) {
    if (!this.refs.panel) return;
    const { height } = this.#getViewportSize();
    // Reserve pill height (40px) + root gap (12px) + safe top margin (16px).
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

    const video = document.querySelector('video');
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
    // Clean up any prior subscription/timer/host before (re-)building the Shadow DOM tree.
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.#clearTimers();
    if (this.host) {
      this.host.remove();
      this.host = null;
    }

    this.host = document.createElement('div');
    this.host.id = HOST_ID;
    this.shadow = this.host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = LIQUID_GLASS_STYLES;

    const initial = this.bridge.getState();

    // Floating Pill Trigger
    const pillDot = el('span', { className: 'ta-pill-dot' });
    const pillCount = el('span', { className: 'ta-pill-count' }, '0');
    const pill = el(
      'button',
      {
        type: 'button',
        className: 'ta-pill',
        title: 'Toggle Twitch Adblock Control Center',
      },
      pillDot,
      createIcon(ICONS.shield, { size: 15, className: 'ta-pill-icon' }),
      el('span', { className: 'ta-pill-label' }, 'Adblock'),
      pillCount
    );

    // Header
    const closeBtn = el(
      'button',
      {
        type: 'button',
        className: 'ta-close-btn',
        title: 'Close',
        onClick: () => this.#setOpen(false),
      },
      createIcon(ICONS.close, { size: 14 })
    );

    const header = el(
      'div',
      { className: 'ta-header' },
      el(
        'div',
        { className: 'ta-brand' },
        el('div', { className: 'ta-brand-mark' }, createIcon(ICONS.shieldCheck, { size: 16 })),
        el(
          'div',
          { className: 'ta-title-group' },
          el(
            'div',
            { className: 'ta-title-line' },
            el('span', { className: 'ta-title' }, 'Twitch Adblock'),
            el('span', { className: 'ta-version-pill' }, `v${this.bridge.version}`)
          ),
          el(
            'span',
            { className: 'ta-subtitle' },
            'PlugPlayStudio · ',
            el(
              'a',
              {
                className: 'ta-support-link',
                href: 'https://buymeacoffee.com/giginotv',
                target: '_blank',
                rel: 'noopener noreferrer',
                dataset: { taSafeLink: '1' },
                'aria-label': 'Buy Me a Coffee – Support PlugPlayStudio',
              },
              createIcon(
                [
                  'M17 8h1a4 4 0 0 1 0 8h-1',
                  'M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z',
                  'M6 2v2',
                  'M10 2v2',
                  'M14 2v2',
                ],
                { size: 11, className: 'ta-support-icon' }
              ),
              'Buy Me a Coffee'
            )
          )
        )
      ),
      closeBtn
    );

    // Telemetry Card
    const stageDot = el('span', { className: 'ta-badge-dot' });
    const stageValue = el('span', {}, 'Idle');
    const proxyDot = el('span', { className: 'ta-badge-dot' });
    const proxyValue = el('span', {}, 'Disabled');
    const adDot = el('span', { className: 'ta-badge-dot' });
    const adValue = el('span', {}, 'Live Clean');
    const blockedValue = el('span', {}, '0');
    const sessionBlockedValue = el('span', { style: 'opacity:0.65;font-size:11px;margin-left:5px;' }, '· 0 sess.');

    const telemetryCard = el(
      'div',
      { className: 'ta-card' },
      el(
        'div',
        { className: 'ta-telemetry' },
        el(
          'div',
          { className: 'ta-metric' },
          el('span', { className: 'ta-metric-label' }, 'Pipeline Stage'),
          el('div', { className: 'ta-metric-value' }, stageDot, stageValue)
        ),
        el(
          'div',
          { className: 'ta-metric' },
          el('span', { className: 'ta-metric-label' }, 'Manifest Proxy'),
          el('div', { className: 'ta-metric-value' }, proxyDot, proxyValue)
        ),
        el(
          'div',
          { className: 'ta-metric' },
          el('span', { className: 'ta-metric-label' }, 'Stream State'),
          el('div', { className: 'ta-metric-value' }, adDot, adValue)
        ),
        el(
          'div',
          { className: 'ta-metric' },
          el('span', { className: 'ta-metric-label' }, 'Ads Blocked'),
          el('div', { className: 'ta-metric-value' }, blockedValue, sessionBlockedValue)
        )
      )
    );

    // Master Switch Card
    const enabledToggle = createToggleRow({
      id: 'ta-enabled',
      title: 'Enable Adblock',
      subtitle: 'Master protection across all Twitch players',
      checked: initial.config.enabled,
      onChange: (val) => this.bridge.updateConfig({ enabled: val }),
    });
    const masterCard = el('div', { className: 'ta-card' }, enabledToggle.row);

    // Manifest Proxy Card
    const useProxyToggle = createToggleRow({
      id: 'ta-use-proxy',
      title: 'Use Manifest Proxy',
      subtitle: 'Stage 1 clean master playlist with auto-fallback',
      checked: initial.config.useProxy,
      onChange: (val) => this.bridge.updateConfig({ useProxy: val }),
    });
    const proxyUrlInput = createInputRow({
      id: 'ta-proxy-url',
      label: 'Backend Proxy URL',
      type: 'url',
      placeholder: 'https://proxy.example.com',
      value: initial.config.proxyUrl,
      onCommit: (val) => this.bridge.updateConfig({ proxyUrl: val }),
    });
    const proxyApiKeyInput = createInputRow({
      id: 'ta-proxy-key',
      label: 'API Key',
      type: 'password',
      placeholder: 'Optional X-Api-Key',
      value: initial.config.proxyApiKey,
      toggleReveal: true,
      onCommit: (val) => this.bridge.updateConfig({ proxyApiKey: val }),
    });
    const proxyCard = el(
      'div',
      { className: 'ta-card' },
      useProxyToggle.row,
      proxyUrlInput.row,
      proxyApiKeyInput.row
    );

    // Playback & Quality Card
    const qualityLockToggle = createToggleRow({
      id: 'ta-quality-lock',
      title: 'Background Quality Forcelock',
      subtitle: 'Prevent quality drop when tab is hidden',
      checked: initial.config.qualityForcelock,
      onChange: (val) => this.bridge.updateConfig({ qualityForcelock: val }),
    });

    const qualityButtons = QUALITY_OPTIONS.map((quality) =>
      el(
        'button',
        {
          type: 'button',
          className: 'ta-quality-pill',
          dataset: { quality },
          onClick: () => this.bridge.updateConfig({ preferredQuality: quality }),
        },
        quality === 'chunked' ? 'Source' : quality
      )
    );

    const qualityRow = el(
      'div',
      { className: 'ta-field-row' },
      el('span', { className: 'ta-field-label' }, 'Preferred Quality'),
      el('div', { className: 'ta-quality-grid' }, ...qualityButtons)
    );

    const allow2kToggle = createToggleRow({
      id: 'ta-allow-2k',
      title: 'Allow 2K / HEVC / AV1',
      subtitle: 'Disable to force H.264 against Error #4000',
      checked: initial.config.allow2kHevc,
      onChange: (val) => this.bridge.updateConfig({ allow2kHevc: val }),
    });

    const strictModeToggle = createToggleRow({
      id: 'ta-strict-mode',
      title: 'Strict Segment Filter',
      subtitle: 'Strip safe leading/trailing ad segments & tracking',
      checked: initial.config.strictMode,
      onChange: (val) => this.bridge.updateConfig({ strictMode: val }),
    });

    const playbackCard = el(
      'div',
      { className: 'ta-card' },
      qualityLockToggle.row,
      qualityRow,
      allow2kToggle.row,
      strictModeToggle.row
    );

    // Diagnostics & Reset Card
    const debugToggle = createToggleRow({
      id: 'ta-debug-logging',
      title: 'Debug Logging',
      subtitle: 'Record verbose pipeline diagnostics',
      checked: initial.config.debugLogging,
      onChange: (val) => this.bridge.updateConfig({ debugLogging: val }),
    });

    const copyLogsBtn = el(
      'button',
      {
        type: 'button',
        className: 'ta-btn',
        onClick: () => this.#copyLogs(),
      },
      createIcon(ICONS.copy, { size: 13 }),
      el('span', {}, 'Debug-Logs kopieren')
    );

    const clearLogsBtn = el(
      'button',
      {
        type: 'button',
        className: 'ta-btn',
        onClick: () => this.bridge.clearLogs(),
      },
      createIcon(ICONS.trash, { size: 13 }),
      el('span', {}, 'Clear Logs')
    );

    const resetBtn = el(
      'button',
      {
        type: 'button',
        className: 'ta-btn ta-btn-destructive',
        onClick: () => this.bridge.resetConfig(),
      },
      createIcon(ICONS.reset, { size: 13 }),
      el('span', {}, 'Reset to Defaults')
    );

    const diagnosticsCard = el(
      'div',
      { className: 'ta-card' },
      debugToggle.row,
      el('div', { className: 'ta-actions' }, copyLogsBtn, clearLogsBtn, resetBtn)
    );

    // Appearance & Personalization Card (Accent Color Picker closed by default)
    const colorPicker = createColorPicker({
      initialColor: initial.config.accentColor || DEFAULT_ACCENT_HEX,
      onPreview: (hex) => applyThemeTokens(this.host, {
        accentColor: hex,
        performanceMode: this.bridge.getState().config.performanceMode,
        reducedMotion: this.bridge.getState().config.reducedMotion,
      }),
      onSave: (hex) => this.bridge.updateConfig({ accentColor: hex }),
      onCancel: (savedHex) => applyThemeTokens(this.host, {
        accentColor: savedHex,
        performanceMode: this.bridge.getState().config.performanceMode,
        reducedMotion: this.bridge.getState().config.reducedMotion,
      }),
      onReset: (defaultHex) => this.bridge.updateConfig({ accentColor: defaultHex }),
    });

    const performanceModeToggle = createToggleRow({
      id: 'ta-performance-mode',
      title: 'Performance Mode',
      subtitle: 'Disable blur effects for lower GPU usage',
      checked: initial.config.performanceMode,
      onChange: (val) => this.bridge.updateConfig({ performanceMode: val }),
    });

    const reducedMotionToggle = createToggleRow({
      id: 'ta-reduced-motion',
      title: 'Reduced Motion',
      subtitle: 'Disable UI transitions and spring animations',
      checked: initial.config.reducedMotion,
      onChange: (val) => this.bridge.updateConfig({ reducedMotion: val }),
    });

    const appearanceCard = el(
      'div',
      { className: 'ta-card' },
      colorPicker.root,
      performanceModeToggle.row,
      reducedMotionToggle.row
    );

    // Modular Extension Slots prepared for Phase 07–09 (hidden while empty; no fake controls)
    const extensionSlots = {
      streamContinuity: createExtensionSlot('stream-continuity'),
      watchdogSafeMode: createExtensionSlot('watchdog-safe-mode'),
      qualityLockDiagnostics: createExtensionSlot('quality-lock-diagnostics'),
    };

    const panel = el(
      'section',
      { className: 'ta-panel', role: 'dialog', 'aria-label': 'Twitch Adblock Settings' },
      header,
      el(
        'div',
        { className: 'ta-scroll' },
        telemetryCard,
        masterCard,
        extensionSlots.streamContinuity.element,
        extensionSlots.watchdogSafeMode.element,
        createSectionLabel('Appearance'),
        appearanceCard,
        createSectionLabel('Playback & Quality'),
        playbackCard,
        extensionSlots.qualityLockDiagnostics.element,
        createSectionLabel('Manifest Proxy'),
        proxyCard,
        createSectionLabel('Diagnostics'),
        diagnosticsCard
      )
    );

    const toastDot = el('span', { className: 'ta-toast-dot' });
    const toastText = el('span', {}, 'Blocking Ads');
    const toast = el(
      'div',
      { className: 'ta-toast', role: 'status', 'aria-live': 'polite' },
      toastDot,
      createIcon(ICONS.shield, { size: 14 }),
      toastText
    );

    const root = el('div', { className: 'ta-root' }, panel, pill);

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
      copyLogsBtn,
    };

    this.extensionSlots = extensionSlots;
    applyThemeTokens(this.host, {
      accentColor: initial.config.accentColor,
      performanceMode: initial.config.performanceMode,
      reducedMotion: initial.config.reducedMotion,
    });

    this.#bindPillDragAndToggle(pill, root);
    this.unsubscribe = this.bridge.subscribe((state) => this.#renderState(state));
  }

  #setOpen(open) {
    this.isOpen = open;
    this.refs.panel.classList.toggle('is-open', open);
  }

  #bindPillDragAndToggle(pill, root) {
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startRight = 20;
    let startBottom = 20;
    let currentRight = 20;
    let currentBottom = 20;

    pill.addEventListener('pointerdown', (event) => {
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

    pill.addEventListener('pointermove', (event) => {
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
          pillBottom: currentBottom,
        });
      } else {
        this.#setOpen(!this.isOpen);
      }
    };

    pill.addEventListener('pointerup', endDrag);
    pill.addEventListener('pointercancel', endDrag);
  }

  formatDiagnosticsSnapshot(state, cosmeticStats) {
    const status = state?.status || {};
    const candidateRejections = Array.isArray(status.lastCleanMasterCandidateRejections)
      ? status.lastCleanMasterCandidateRejections
      : [];
    const diag = cosmeticStats?.diagnostics || {};
    const protectedByCategory = cosmeticStats?.protectedByCategory || {
      self: diag.protectedSelfSkipped ?? 0,
      ancestor: diag.protectedAncestorSkipped ?? 0,
      descendant: diag.protectedDescendantSkipped ?? 0,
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
        preferredQuality: status.preferredQuality ?? 'chunked',
        bestAcquiredResolution: status.bestAcquiredResolution ?? null,
        bestAcquiredLabel: status.bestAcquiredLabel ?? null,
        isDowngradedQuality: Boolean(status.isDowngradedQuality),
        decodedResolution: status.decodedResolution ?? null,
        qualityRestoreState: status.qualityRestoreState ?? 'idle',
        qualityRestoredCount: status.qualityRestoredCount ?? 0,
        qualityRestoreAttemptsCount: status.qualityRestoreAttemptsCount ?? 0,
        skipped: status.cleanMasterSkippedCount ?? 0,
        lastSkipReason: status.lastCleanMasterSkipReason ?? null,
      },
      playback: {
        activeStage: status.activeStage ?? 'idle',
        isAdActive: Boolean(status.isAdActive),
        secondaryAdActive: Boolean(status.secondaryAdActive),
        activeAdContextsCount: status.activeAdContextsCount ?? 0,
        pbpScenario: status.pbpScenario ?? 'none',
        pbpScenarioARecoveryPhase: status.pbpScenarioARecoveryPhase ?? 'idle',
        pbpMutedCount: status.pbpMutedCount ?? 0,
        pbpCollapsedCount: status.pbpCollapsedCount ?? 0,
        handoffPhase: status.handoffPhase ?? 'idle',
        lastTimelineGapSeconds: status.lastTimelineGapSeconds ?? 0,
        masterAcquired: Boolean(status.channelMasterAcquired),
        liveTimelineEstablished: Boolean(status.channelTimelineEstablished),
        safeFallbacksTriggered: status.safeFallbacksTriggered ?? 0,
        liveContentRestoredCount: status.liveContentRestoredCount ?? 0,
        playlistsModifiedCount: status.playlistsModifiedCount ?? 0,
        adSegmentsModifiedCount: status.adSegmentsModifiedCount ?? 0,
        recoveryState: status.recoveryState ?? 'idle',
        playbackOutcome: status.playbackOutcome ?? 'unknown',
        watchdogSafeMode: {
          state: status.watchdogState ?? 'normal',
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
          lastRecoveryOutcome: status.lastRecoveryOutcome ?? null,
        },
      },
      hooks: status.hookDiagnostics
        ? {
          masterFetch: status.hookDiagnostics.masterFetch ?? 0,
          masterXhr: status.hookDiagnostics.masterXhr ?? 0,
          masterWorker: status.hookDiagnostics.masterWorker ?? 0,
          mediaFetch: status.hookDiagnostics.mediaFetch ?? 0,
          mediaXhr: status.hookDiagnostics.mediaXhr ?? 0,
          mediaWorker: status.hookDiagnostics.mediaWorker ?? 0,
          redirectedMaster: status.hookDiagnostics.redirectedMaster ?? 0,
          masterProxyMessages: status.hookDiagnostics.masterProxyMessages ?? 0,
        }
        : null,
      cosmetic: cosmeticStats
        ? {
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
          navigationReconciliations:
            cosmeticStats.navigationReconciliations ?? diag.navigationReconciliation ?? 0,
          cssEffectivenessFailures: cosmeticStats.cssEffectivenessFailures ?? 0,
        }
        : null,
    };
    return `[Diagnostics Snapshot]\n${JSON.stringify(snapshot, null, 2)}`;
  }

  buildDebugLogExport() {
    const userAgent = globalThis.navigator?.userAgent || '';
    const browser = userAgent.match(/(Firefox|Edg|Chrome|Chromium|Version)\/([\d.]+)/i)?.[0] || 'nicht zuverlässig ermittelbar';
    const managerInfo = typeof GM_info === 'object' && GM_info
      ? `${GM_info.scriptHandler || GM_info.script?.handler || 'Userscript-Manager'} ${GM_info.version || ''}`.trim()
      : 'nicht zuverlässig ermittelbar';
    const logsText = this.bridge.exportDiagnosticReport?.({ browser, manager: managerInfo })
      || this.bridge.exportLogs() || 'No log entries recorded yet.';
    const state = this.bridge.getState?.() ?? null;
    const cosmeticStats = this.bridge.getCosmeticStats?.() ?? null;
    const snapshotText = redactString(this.formatDiagnosticsSnapshot(state, cosmeticStats));
    return `${logsText}\n\n${snapshotText}`;
  }

  async #copyLogs() {
    const text = this.buildDebugLogExport();
    try {
      await navigator.clipboard.writeText(text);
      this.#flashCopySuccess();
    } catch {
      // Fallback for restricted clipboard permissions
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();
      if (!copied) throw new Error('Clipboard fallback did not confirm copying');
      this.#flashCopySuccess();
    }
  }

  #flashCopySuccess() {
    const btn = this.refs.copyLogsBtn;
    btn.classList.add('is-success');
    btn.replaceChildren(createIcon(ICONS.check, { size: 13 }), el('span', {}, 'Kopiert!'));

    clearTimeout(this.copyResetTimer);
    this.copyResetTimer = setTimeout(() => {
      btn.classList.remove('is-success');
      btn.replaceChildren(createIcon(ICONS.copy, { size: 13 }), el('span', {}, 'Debug-Logs kopieren'));
    }, 1800);
  }

  #renderState(state) {
    if (!this.refs.panel) return;
    const { config, status } = state;

    const hasUnplayablePlaylist = status.hasPlayableSegments === false;
    const hasPlaylistError = status.lastPlaylistError === true;
    const hasSecondaryAd = Boolean(status.secondaryAdActive);
    const hasActiveAd = Boolean(status.isAdActive || hasSecondaryAd);
    const isRestrictedIdle =
      !hasActiveAd &&
      status.activeStage === 'idle' &&
      (status.interceptionMode === 'restricted-main-thread-only' ||
        status.interceptionMode === 'unavailable');
    const isAwaitingStream =
      !hasActiveAd &&
      !isRestrictedIdle &&
      !hasUnplayablePlaylist &&
      !hasPlaylistError &&
      status.hlsPlaylistsProcessed === 0;

    // Pill Status
    if (!config.enabled) {
      this.refs.pillDot.dataset.state = 'disabled';
    } else if (hasActiveAd || hasUnplayablePlaylist || hasPlaylistError) {
      this.refs.pillDot.dataset.state = 'ad';
    } else if (status.proxyStatus === 'fallback' || isRestrictedIdle) {
      this.refs.pillDot.dataset.state = 'fallback';
    } else {
      this.refs.pillDot.dataset.state = 'ok';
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

    // Telemetry
    const effectiveStage =
      status.activeStage === 'idle' && hasSecondaryAd
        ? (status.secondaryAdStage || 'passthrough')
        : status.activeStage;
    const nextStageText =
      effectiveStage === 'passthrough' && hasActiveAd
        ? 'Passthrough'
        : formatStageLabel(effectiveStage, status.interceptionMode);
    if (this.refs.stageValue.textContent !== nextStageText) {
      this.refs.stageValue.textContent = nextStageText;
    }
    this.refs.stageDot.dataset.tone =
      effectiveStage === 'idle'
        ? isRestrictedIdle
          ? 'warn'
          : 'muted'
        : effectiveStage === 'safe-fallback' || effectiveStage === 'ad-blocking-gap' || (effectiveStage === 'passthrough' && hasActiveAd)
          ? 'warn'
          : effectiveStage === 'stage-1-proxy'
            ? 'accent'
            : 'ok';

    const proxyInfo = formatProxyHealth(status.proxyStatus);
    if (this.refs.proxyValue.textContent !== proxyInfo.label) {
      this.refs.proxyValue.textContent = proxyInfo.label;
    }
    this.refs.proxyDot.dataset.tone = proxyInfo.tone;

    const lifecycle = status.adBreakLifecycleState || null;
    let nextAdText = 'Live · No Ads Detected';
    let nextAdTone = 'ok';
    if (hasUnplayablePlaylist && effectiveStage !== 'ad-blocking-gap') {
      nextAdText = 'No Playable Segments';
      nextAdTone = 'warn';
    } else if (hasPlaylistError) {
      nextAdText = 'Processing Error';
      nextAdTone = 'warn';
    } else if (hasSecondaryAd && !status.isAdActive) {
      nextAdText = 'Side-Player Ad Active';
      nextAdTone = 'warn';
    } else if (status.recoveryState === 'pending' || status.pbpScenarioARecoveryPhase === 'recovering-main') {
      nextAdText = 'Recovering Playback';
      nextAdTone = 'warn';
    } else if (lifecycle === 'failed-confirmed-ad') {
      nextAdText = 'Ad Blocking Failed';
      nextAdTone = 'warn';
    } else if (lifecycle === 'confirmed-blocked' && status.isAdActive) {
      nextAdText = 'Ad Blocked';
      nextAdTone = 'ok';
    } else if (effectiveStage === 'ad-blocking-gap') {
      nextAdText = 'Ad Slot Gap Active';
      nextAdTone = 'warn';
    } else if (effectiveStage === 'safe-fallback') {
      nextAdText = 'Safe Fallback Active';
      nextAdTone = 'warn';
    } else if (status.isAdActive) {
      if (effectiveStage === 'passthrough') {
        nextAdText = 'Ad Blocking Failed';
      } else if (hasSecondaryAd) {
        nextAdText = 'Ad Break · Multi-Player Active';
      } else if (
        effectiveStage === 'stage-1-proxy' ||
        effectiveStage === 'stage-2-clean-master' ||
        effectiveStage === 'stage-3-strict'
      ) {
        nextAdText = 'Blocking Ad';
      } else {
        nextAdText = 'Ad Detected';
      }
      nextAdTone = 'warn';
    } else if (isRestrictedIdle) {
      nextAdText = 'Unmonitored';
      nextAdTone = 'warn';
    } else if (isAwaitingStream) {
      nextAdText = 'Waiting for Stream';
      nextAdTone = 'muted';
    } else if (status.recoveryState === 'timed-out' || status.recoveryState === 'failed') {
      nextAdText = 'Recovery Timed Out';
      nextAdTone = 'warn';
    } else if (status.adSuppressionOutcome === 'unconfirmed') {
      nextAdText = 'Blocking Unconfirmed';
      nextAdTone = 'warn';
    } else if ((status.liveContentRestoredCount ?? 0) > 0) {
      nextAdText = lifecycle === 'confirmed-blocked' ? 'Ad Blocked' : 'Live Playlist Restored';
      nextAdTone = 'ok';
    } else if (status.activeStage === 'stage-2-clean-master') {
      nextAdText = 'Clean Candidate · Unverified';
      nextAdTone = 'ok';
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
    const nextSessionText = `· ${sessionBlocked} sess.`;
    if (this.refs.sessionBlockedValue && this.refs.sessionBlockedValue.textContent !== nextSessionText) {
      this.refs.sessionBlockedValue.textContent = nextSessionText;
    }
    const nextBreakdownTitle = `Total: ${totalBlocked} · Session: ${sessionBlocked} · Detected: ${detectedCount} · Unconfirmed: ${unconfirmedCount} · Failed: ${failedCount}`;
    if (this.refs.blockedValue.parentElement && this.refs.blockedValue.parentElement.title !== nextBreakdownTitle) {
      this.refs.blockedValue.parentElement.title = nextBreakdownTitle;
    }

    // Phase 08: reuse prepared watchdogSafeMode extension slot (ADR-023 Design-Freeze intact; hidden during normal playback)
    const wdSlot = this.extensionSlots?.watchdogSafeMode;
    if (wdSlot) {
      const wdState = status.safeModeActive ? 'safe-mode' : (status.watchdogState ?? 'normal');
      const wdLabel =
        wdState === 'safe-mode'
          ? `Safe Mode Active${status.safeModeReason ? ` · ${status.safeModeReason}` : ''}`
          : wdState === 'recovering'
            ? 'Recovery Active'
            : wdState === 'issue-detected'
              ? 'Playback Issue Detected'
              : wdState === 'recovered'
                ? 'Playback Recovered'
                : null;
      if (wdLabel) {
        if (this._lastWatchdogSlotLabel !== wdLabel) {
          this._lastWatchdogSlotLabel = wdLabel;
          wdSlot.mount(el('div', { className: 'ta-section-label', dataset: { watchdogState: wdState } }, wdLabel));
        }
      } else if (this._lastWatchdogSlotLabel) {
        this._lastWatchdogSlotLabel = null;
        wdSlot.clear();
      }
    }

    // Toggles
    this.refs.enabledInput.checked = config.enabled;
    this.refs.useProxyInput.checked = config.useProxy;
    this.refs.qualityLockInput.checked = config.qualityForcelock;
    this.refs.allow2kInput.checked = config.allow2kHevc;
    this.refs.strictModeInput.checked = config.strictMode;
    this.refs.debugInput.checked = config.debugLogging;
    if (this.refs.performanceModeInput) {
      this.refs.performanceModeInput.checked = Boolean(config.performanceMode);
      this.refs.performanceModeInput.setAttribute('aria-checked', String(Boolean(config.performanceMode)));
    }
    if (this.refs.reducedMotionInput) {
      this.refs.reducedMotionInput.checked = Boolean(config.reducedMotion);
      this.refs.reducedMotionInput.setAttribute('aria-checked', String(Boolean(config.reducedMotion)));
    }
    if (this.refs.colorPicker && !this.refs.colorPicker.isOpen()) {
      this.refs.colorPicker.setSavedColor(config.accentColor);
      applyThemeTokens(this.host, {
        accentColor: config.accentColor,
        performanceMode: config.performanceMode,
        reducedMotion: config.reducedMotion,
      });
    } else if (this.host) {
      if (config.performanceMode) this.host.setAttribute?.('data-performance-mode', 'true');
      else this.host.removeAttribute?.('data-performance-mode');
      if (config.reducedMotion) this.host.setAttribute?.('data-reduced-motion', 'true');
      else this.host.removeAttribute?.('data-reduced-motion');
    }

    // Inputs (preserve active typing focus)
    if (this.shadow.activeElement !== this.refs.proxyUrlInput) {
      this.refs.proxyUrlInput.value = config.proxyUrl;
    }
    if (this.shadow.activeElement !== this.refs.proxyApiKeyInput) {
      this.refs.proxyApiKeyInput.value = config.proxyApiKey;
    }

    // Quality Pills
    for (const btn of this.refs.qualityButtons) {
      btn.classList.toggle('is-active', btn.dataset.quality === config.preferredQuality);
    }

    // Pill Position (avoid fighting active pointer drag)
    if (!this.isDragging) {
      const clamped = this.#clampPillPosition(config.pillRight, config.pillBottom);
      this.refs.root.style.right = `${clamped.right}px`;
      this.refs.root.style.bottom = `${clamped.bottom}px`;
      this.#updatePanelMaxHeight(clamped.bottom);
    }

    // Live Ad-Blocking / Ad-Finished Toast Feedback
    const isAdActive = Boolean(status.isAdActive);
    if (isAdActive) {
      if (this.adToastTimer !== null) {
        clearTimeout(this.adToastTimer);
        this.adToastTimer = null;
      }
      const stageLabel = formatStageLabel(status.activeStage, status.interceptionMode);
      const profileSuffix = status.activeProfile ? ` (${status.activeProfile})` : '';
      if (status.activeStage === 'safe-fallback') {
        this.refs.toastDot.dataset.tone = 'warn';
        this.refs.toastText.textContent = 'Ad Blocking Unavailable · Safe Fallback';
      } else if (status.activeStage === 'passthrough') {
        this.refs.toastDot.dataset.tone = 'warn';
        this.refs.toastText.textContent = 'Ad Break · Blocking Unavailable';
      } else {
        this.refs.toastDot.dataset.tone = 'blocking';
        this.refs.toastText.textContent =
          stageLabel === 'Idle'
            ? 'Modifying Playlist'
            : `Modifying Playlist · ${stageLabel}${profileSuffix}`;
      }
      this.#positionToast();
      this.refs.toast.classList.add('is-visible');
    } else if (this.prevIsAdActive) {
      if (this.adToastTimer !== null) {
        clearTimeout(this.adToastTimer);
      }
      this.refs.toastDot.dataset.tone = 'clean';
      this.refs.toastText.textContent = 'Ad Break Finished · Clean Playlist';
      this.#positionToast();
      this.refs.toast.classList.add('is-visible');
      this.adToastTimer = setTimeout(() => {
        this.refs.toast?.classList.remove('is-visible');
        this.adToastTimer = null;
      }, 3000);
    }
    this.prevIsAdActive = isAdActive;
  }
}

export function mountLiquidGlassUI(bridge) {
  const ui = new LiquidGlassUI(bridge);
  ui.mount();
  return ui;
}
