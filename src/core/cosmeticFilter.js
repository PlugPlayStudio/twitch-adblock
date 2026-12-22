import { PAGE_COSMETIC_STYLES } from '../ui/styles.js';

const COSMETIC_STYLE_ID = 'twitch-adblock-cosmetic-css';
const HIDDEN_ATTR = 'data-ta-cosmetic-hidden';
const MAX_HIDDEN_ELEMENTS = 200;
const MAX_PENDING_ROOTS = 256;
let nextMarkerOwnerId = 0;

export const COSMETIC_AD_SELECTORS = [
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
  '[data-a-target="ad-Visit-Advertiser-Link"]',
  '[data-a-target="video-ad-label"]',
  '[data-a-target="video-ad-countdown"]',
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
  '.stream-display-ad',
  '.display-ad-banner',
  '.side-nav-ad-slot',
  '.video-ad-upsell-banner',
  '.turbo-upsell-banner',
  '.turbo-promo-banner',
  'a[href*="/turbo"][data-a-target*="upsell"]',
];

const COMBINED_AD_SELECTOR = COSMETIC_AD_SELECTORS.join(', ');

const STRUCTURAL_PROMO_CANDIDATE_SELECTORS = [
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
  '[data-a-target*="emote-promo"]',
];

const COMBINED_STRUCTURAL_PROMO_SELECTOR = STRUCTURAL_PROMO_CANDIDATE_SELECTORS.join(', ');
const PLAYER_AD_COPY_CANDIDATE_SELECTOR = '[data-a-target="video-player"] div, [data-a-target="video-player"] span, [data-a-target="video-player"] p, [data-a-target="video-player"] button, [data-a-target="video-player"] a, .video-player div, .video-player span, .video-player p, .video-player button, .video-player a';

const COMBINED_CANDIDATE_SELECTOR = [
  ...COSMETIC_AD_SELECTORS,
  ...STRUCTURAL_PROMO_CANDIDATE_SELECTORS,
].join(', ');

const CHAT_SCOPED_PROMO_SELECTOR = '[data-test-selector="chat-private-callout-queue__callout-container"]';
const CHAT_PROTECTED_SUBAREA_SELECTOR =
  '[data-a-target="chat-scroller"], [data-test-selector="chat-scrollable-area__message-container"], [role="log"], [data-a-target="chat-input"], [data-a-target="video-player"], .video-player';
const PROMO_MODERATION_OR_SAFETY_RE = /(?:^|[-_.\s])(?:moderation|automod|security|safety|consent|login|error|warning|ban|timeout)(?:$|[-_.\s])/i;
const PROMO_MULTILINGUAL_TEXT_RE =
  /(?:twitch turbo|werbefrei|ad-free|prime gaming|animierte emotes|animated emotes)/i;
const PLAYER_AD_COPY_RE = /^(?:(?:.+?)\s+(?:macht\s+(?:gerade\s+)?eine\s+werbepause|is\s+taking\s+an\s+ad\s+break)|bleib\s+dran,?\s+um\s+(?:den\s+)?stream(?:er)?\s+zu\s+unterst[uü]tzen|stay\s+tuned\s+to\s+support\s+(?:the\s+)?stream(?:er)?|commercial\s+break(?:\s+in\s+progress)?|(?:werbeanzeige|ad)\s+\d+\s+(?:von|of)\s+\d+(?:\s*\(\d{1,2}:\d{2}\))?|(?:werbung|anzeige|advertisement|ad)(?:\s*:\s*|\s+(?:(?:beginnt|starts?)\s+in\s+)?)\d{1,2}:\d{2}|werbung|advertisement|ad)\.?$/i;
const PLAYER_AD_ATTR_RE = /(?:ad[-_](?:overlay|countdown|label|info|notice|banner|learn[-_]more)|visit[-_]advertiser|sad[-_]overlay|advertisement|commercial[-_]break)/i;
const PLAYER_PROTECTED_CONTENT_RE = /(?:bonus[-_ ]?round|bonusrunde|gift[-_ ]?sub|geschenkabo|subscribe|subscription)/i;
const PLAYER_CONTAINER_SELECTOR = '[data-a-target="video-player"], .video-player';
const PROMO_ACTION_SELECTOR =
  'a[href*="/turbo"], a[href*="/products/turbo"], a[href*="gaming.amazon.com"], a[href*="twitch.amazon.com"], [data-a-target*="turbo"], [data-a-target*="prime-offer"], [data-a-target*="prime-promo"], [data-a-target*="emote-promo"], [data-a-target*="upsell"]';
const CALLOUT_PRIMARY_SELECTOR = '[data-a-target="chat-private-callout__primary-button"]';
const CALLOUT_CLOSE_SELECTOR = '[data-a-target*="close"], [data-test-selector*="close"], [data-a-target*="dismiss"]';

const PROTECTED_SELECTORS = [
  'video',
  '#twitch-adblock-ui-host',
  '[data-a-target="player-controls"]',
  '[data-a-target="video-player"]',
  '[data-a-target="chat-scroller"]',
  '.chat-room',
  '.video-player',
  '[data-a-target*="subscribe"]',
  '[data-test-selector*="subscribe"]',
  '[data-a-target*="consent"]',
  '#onetrust-banner-sdk',
  '[data-a-target*="login"]',
  '[data-a-target*="passport"]',
  '[data-a-target="user-card-modal"]',
  '[data-a-target*="notification"]',
  '[role="alertdialog"]',
  '[role="dialog"]',
  '[role="alert"]',
  '[role="status"]',
  '[aria-live]',
  '[aria-modal="true"]',
];

const COMBINED_PROTECTED_SELECTOR = PROTECTED_SELECTORS.join(', ');
const VIDEO_CONTAINER_PROTECTED_SELECTORS = new Set([
  '[data-a-target="video-player"]',
  '.video-player',
]);
const CHAT_CONTAINER_PROTECTED_SELECTORS = new Set(['.chat-room']);
const COMBINED_VIDEO_CONTAINER_PROTECTED_SELECTOR = Array.from(VIDEO_CONTAINER_PROTECTED_SELECTORS).join(', ');
const COMBINED_CHAT_CONTAINER_PROTECTED_SELECTOR = Array.from(CHAT_CONTAINER_PROTECTED_SELECTORS).join(', ');
const COMBINED_NON_PLAYER_PROTECTED_SELECTOR = PROTECTED_SELECTORS
  .filter(
    (selector) =>
      !VIDEO_CONTAINER_PROTECTED_SELECTORS.has(selector) &&
      !CHAT_CONTAINER_PROTECTED_SELECTORS.has(selector)
  )
  .join(', ');

const SEPARATE_AD_VIDEO_SELECTOR = 'video[data-a-target*="ad-video"]';
const EXPLICIT_AD_CONTAINER_SELECTOR = [
  '[data-a-target*="display-ad"]',
  '[data-a-target*="companion-ad"]',
  '[data-a-target*="ad-overlay"]',
  '[data-a-target*="ad-popup"]',
  '[data-test-selector*="display-ad"]',
  '[data-test-selector="sda-container"]',
  '[data-test-selector="stream-display-ad"]',
  '[data-a-target="stream-display-ad"]',
  '.stream-display-ad',
  '.display-ad-banner',
].join(', ');
const NON_AD_VIDEO_ATTR_RE = /(?:main|primary|preview|thumbnail|clip|vod|streamer|live-player|channel-player)/i;

/**
 * Returns true only for provably separate ad <video> elements.
 * Protects the main player, legitimate preview/streamer videos, and reused
 * MSE (blob:) player elements unless explicitly nested inside an ad container.
 */
export function isExplicitSeparateAdVideo(el) {
  if (!el || typeof el.matches !== 'function') return false;
  if (!el.tagName || String(el.tagName).toLowerCase() !== 'video') return false;
  try {
    if (!el.matches(SEPARATE_AD_VIDEO_SELECTOR)) return false;
  } catch {
    return false;
  }
  const aTarget = String(el.getAttribute?.('data-a-target') || '');
  const testSel = String(el.getAttribute?.('data-test-selector') || '');
  const className = String(el.getAttribute?.('class') || el.className || '');
  const id = String(el.id || '');
  if (
    NON_AD_VIDEO_ATTR_RE.test(aTarget) ||
    NON_AD_VIDEO_ATTR_RE.test(testSel) ||
    NON_AD_VIDEO_ATTR_RE.test(className) ||
    NON_AD_VIDEO_ATTR_RE.test(id)
  ) {
    return false;
  }
  // Never hide a <video> solely based on an ad-video attribute outside an
  // explicitly identified ad container (protects main/preview/reused elements).
  let inAdContainer = false;
  let ancestor = el.parentElement;
  while (ancestor) {
    try {
      if (ancestor.matches?.(EXPLICIT_AD_CONTAINER_SELECTOR)) {
        inAdContainer = true;
        break;
      }
    } catch {
      // Ignore selector errors on constrained nodes
    }
    ancestor = ancestor.parentElement;
  }
  if (!inAdContainer) return false;
  return true;
}

/**
 * Structural multi-signal classifier for promotional pop-ups, Twitch Turbo/Prime
 * upsells, and chat callouts without text-only matching.
 * Twitch-internal gift-sub promotions and bonus-round banners are intentionally allowed.
 */
export function isStructuralPromoElement(el) {
  if (!el || typeof el.matches !== 'function') return false;
  if (isPlayerAdOverlayElement(el)) return true;
  const aTarget = String(el.getAttribute?.('data-a-target') || '');
  const testSel = String(el.getAttribute?.('data-test-selector') || '');
  const role = String(el.getAttribute?.('role') || '');
  const attrBlob = `${aTarget} ${testSel} ${role}`;
  if (PROMO_MODERATION_OR_SAFETY_RE.test(attrBlob)) return false;

  try {
    if (el.matches(CHAT_SCOPED_PROMO_SELECTOR)) {
      const hasPrimary = Boolean(el.querySelector?.(CALLOUT_PRIMARY_SELECTOR));
      const hasClose = Boolean(el.querySelector?.(CALLOUT_CLOSE_SELECTOR));
      const hasPromoLink = Boolean(el.querySelector?.(PROMO_ACTION_SELECTOR));
      return (hasPrimary && hasClose) || hasPromoLink;
    }

    const isContainerCandidate = el.matches(COMBINED_STRUCTURAL_PROMO_SELECTOR);
    if (!isContainerCandidate) return false;

    const hasPromoAction = Boolean(el.querySelector?.(PROMO_ACTION_SELECTOR)) || el.matches(PROMO_ACTION_SELECTOR);
    const hasClose = Boolean(el.querySelector?.(CALLOUT_CLOSE_SELECTOR));
    if (!hasPromoAction && !hasClose) return false;

    const hasAttrPromoCue = /(?:turbo|prime-offer|prime-promo|upsell|emote-promo)/i.test(attrBlob);
    const textContent = typeof el.textContent === 'string' ? el.textContent.slice(0, 400) : '';
    const hasTextCue = textContent.length > 0 && PROMO_MULTILINGUAL_TEXT_RE.test(textContent);

    if (hasPromoAction && (hasClose || hasAttrPromoCue || hasTextCue)) {
      return true;
    }
    if (hasClose && (hasAttrPromoCue || (hasTextCue && hasPromoAction))) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Recognizes only explicitly ad-named player nodes or a short allowlisted set
 * of ad copy. Text matching is confined to the player and rejects Twitch's
 * wanted bonus-round, gift-sub, subscription, and normal player content.
 */
export function isPlayerAdOverlayElement(el) {
  if (!el || typeof el.matches !== 'function') return false;
  let inPlayer = false;
  let adAttribute = false;
  let ancestor = el;
  for (let depth = 0; ancestor && depth < 8; depth += 1, ancestor = ancestor.parentElement) {
    try {
      if (ancestor.matches(PLAYER_CONTAINER_SELECTOR)) inPlayer = true;
      if (ancestor !== el && ancestor.matches('[role="dialog"], [role="alertdialog"]')) return false;
    } catch {
      return false;
    }
    const attrBlob = `${ancestor.getAttribute?.('data-a-target') || ''} ${ancestor.getAttribute?.('data-test-selector') || ''} ${ancestor.getAttribute?.('class') || ancestor.className || ''}`;
    if (PLAYER_PROTECTED_CONTENT_RE.test(attrBlob)) return false;
    if (PLAYER_AD_ATTR_RE.test(attrBlob)) adAttribute = true;
  }
  if (!inPlayer) return false;
  if (adAttribute) return true;

  const tag = String(el.tagName || '').toLowerCase();
  if (!['div', 'span', 'p', 'h2', 'h3', 'button', 'a'].includes(tag)) return false;
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  if (role === 'dialog' || role === 'alertdialog' || role === 'alert') return false;
  const text = typeof el.textContent === 'string'
    ? el.textContent.replace(/\s+/g, ' ').trim().slice(0, 180)
    : '';
  if (!text || PLAYER_PROTECTED_CONTENT_RE.test(text)) return false;
  if (PLAYER_AD_COPY_RE.test(text)) return true;
  if (/^(?:weitere\s+informationen|more\s+information|learn\s+more)\.?$/i.test(text)) {
    let parent = el.parentElement;
    for (let depth = 0; parent && depth < 5; depth += 1, parent = parent.parentElement) {
      const parentText = typeof parent.textContent === 'string' ? parent.textContent.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
      const parentAttrs = `${parent.getAttribute?.('data-a-target') || ''} ${parent.getAttribute?.('data-test-selector') || ''} ${parent.getAttribute?.('class') || parent.className || ''}`;
      if (PLAYER_AD_ATTR_RE.test(parentAttrs) || PLAYER_AD_COPY_RE.test(parentText)) return true;
    }
  }
  return false;
}

function isExplicitChatScopedPromo(el) {
  if (!el || typeof el.matches !== 'function') return false;
  try {
    if (!el.matches(CHAT_SCOPED_PROMO_SELECTOR)) return false;
    let ancestor = el.parentElement;
    while (ancestor) {
      if (ancestor.matches?.(CHAT_PROTECTED_SUBAREA_SELECTOR)) return false;
      ancestor = ancestor.parentElement;
    }
    return isStructuralPromoElement(el);
  } catch {
    return false;
  }
}

export function matchesCosmeticAdCandidate(el) {
  if (!el || typeof el.matches !== 'function') return false;
  try {
    if (el.matches(COMBINED_AD_SELECTOR)) return true;
  } catch {
    // Ignore selector errors on constrained nodes
  }
  if (isPlayerAdOverlayElement(el)) return true;
  return isStructuralPromoElement(el);
}

/**
 * Classifies whether an element is or contains protected Twitch core UI
 * (video player, controls, chat, subscribe, login, consent, notifications, or extension UI).
 * Provably separate ad <video> elements (isExplicitSeparateAdVideo) are exempted from
 * the blanket <video> self-protection while still respecting protected ancestors.
 * @returns {'protected-self'|'protected-descendant'|'protected-ancestor'|null}
 */
export function classifyProtection(el) {
  if (!el || typeof el.matches !== 'function') return 'protected-self';
  if (el.id === 'twitch-adblock-ui-host') return 'protected-self';
  const isVideoTag = Boolean(el.tagName && String(el.tagName).toLowerCase() === 'video');
  const separateAdVideo = isVideoTag && isExplicitSeparateAdVideo(el);
  const playerAdOverlay = isPlayerAdOverlayElement(el);
  if (isVideoTag && !separateAdVideo) return 'protected-self';
  const chatScopedPromo = isExplicitChatScopedPromo(el);
  try {
    const ownProtectedMatch = el.matches(COMBINED_PROTECTED_SELECTOR);
    const isAdStatusOnly = playerAdOverlay && el.matches('[role="status"], [aria-live]');
    if (!separateAdVideo && ownProtectedMatch && !isAdStatusOnly) return 'protected-self';
    if (typeof el.querySelector === 'function' && el.querySelector(COMBINED_PROTECTED_SELECTOR)) {
      return 'protected-descendant';
    }
    let ancestor = el.parentElement;
    while (ancestor) {
      if (ancestor.matches?.(COMBINED_NON_PLAYER_PROTECTED_SELECTOR)) {
        if (!(playerAdOverlay && ancestor.matches('[role="status"], [aria-live]'))) return 'protected-ancestor';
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
        return 'protected-ancestor';
      }
      ancestor = ancestor.parentElement;
    }
  } catch {
    return 'protected-self';
  }
  return null;
}

/**
 * Checks whether an element is or contains protected Twitch core UI.
 */
export function isProtectedElement(el) {
  return classifyProtection(el) !== null;
}

/**
 * Narrowly scoped, reversible cosmetic ad & Twitch Turbo promo filter.
 * The filter exclusively owns its marker; display:none is supplied by PAGE_COSMETIC_STYLES.
 */
export class CosmeticAdFilter {
  constructor({ doc = typeof document !== 'undefined' ? document : null, win = typeof window !== 'undefined' ? window : null, logger = null } = {}) {
    this.doc = doc;
    this.win = win;
    this.logger = logger;
    this.markerValue = null;
    this.enabled = false;
    this.observer = null;
    this.pendingRoots = new Set();
    this.flushScheduled = false;
    this.elementsHiddenCount = 0;
    this.hiddenElements = new Map();
    this.navCleanups = [];
    this.pendingDomReady = null;
    this.origPushState = null;
    this.origReplaceState = null;
    this.diagnostics = {
      filterInitialized: 0,
      domScans: 0,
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
      filterDisabled: 0,
    };
  }

  #incDiag(key) {
    if (this.diagnostics[key] < 1_000_000) {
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

  #measureCssEffectiveness() {
    const getComputed =
      typeof this.doc?.defaultView?.getComputedStyle === 'function'
        ? this.doc.defaultView.getComputedStyle.bind(this.doc.defaultView)
        : typeof globalThis.getComputedStyle === 'function'
          ? globalThis.getComputedStyle
          : null;

    let verified = 0;
    let failed = 0;
    let notMeasured = 0;
    const maxChecks = 32;
    let checked = 0;

    for (const [el, record] of this.hiddenElements.entries()) {
      if (checked >= maxChecks) {
        notMeasured += this.hiddenElements.size - checked;
        break;
      }
      checked += 1;
      if (!el || el.isConnected === false || el.getAttribute?.(HIDDEN_ATTR) !== record?.markerValue) {
        notMeasured += 1;
        continue;
      }
      if (!getComputed) {
        notMeasured += 1;
        continue;
      }
      try {
        const computed = getComputed(el);
        if (!computed || typeof computed.display !== 'string') {
          notMeasured += 1;
        } else if (computed.display === 'none') {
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
      styleEl &&
        (!this.markerValue ||
          typeof styleEl.textContent !== 'string' ||
          styleEl.textContent.includes(this.markerValue))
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
        descendant: d.protectedDescendantSkipped,
      },
      markersApplied: d.markerApplied,
      markersRestored: d.markerRestored,
      navigationReconciliations: d.navigationReconciliation,
      cssEffectivenessVerified: effectiveness.verified,
      cssEffectivenessFailures: effectiveness.failed,
      cssEffectivenessNotMeasured: effectiveness.notMeasured,
      diagnostics: { ...d },
    };
  }

  #start() {
    if (!this.doc) return;
    this.#incDiag('filterInitialized');
    this.markerValue = `ta-cosmetic-${(++nextMarkerOwnerId).toString(36)}`;
    this.#injectStyles();
    this.#attachObserver();
    this.#scanSubtree(this.doc.body || this.doc.documentElement);
    this.#attachNavigationHooks();
    if ((!this.doc.body || !this.observer || !this.doc.getElementById?.(COSMETIC_STYLE_ID)) && !this.pendingDomReady) {
      if (typeof this.doc.addEventListener === 'function') {
        const onDomReady = () => {
          this.pendingDomReady = null;
          if (!this.enabled) return;
          this.#injectStyles();
          this.#attachObserver();
          this.#scanSubtree(this.doc.body || this.doc.documentElement);
        };
        this.pendingDomReady = onDomReady;
        this.doc.addEventListener('DOMContentLoaded', onDomReady, { once: true });
      }
    }
  }

  #injectStyles() {
    if (!this.doc?.createElement || !this.markerValue) return;
    const expectedCss = PAGE_COSMETIC_STYLES.replaceAll('__COSMETIC_MARKER_VALUE__', this.markerValue);
    const existing = this.doc.getElementById?.(COSMETIC_STYLE_ID);
    if (existing) {
      if (existing.textContent !== expectedCss) {
        existing.textContent = expectedCss;
      }
      return;
    }
    const mountTarget = this.doc.head || this.doc.documentElement;
    if (!mountTarget?.appendChild) return;
    const style = this.doc.createElement('style');
    style.id = COSMETIC_STYLE_ID;
    style.textContent = expectedCss;
    mountTarget.appendChild(style);
  }

  #removeStyles() {
    try {
      this.doc?.getElementById?.(COSMETIC_STYLE_ID)?.remove?.();
    } catch {
      // Ignore DOM removal errors
    }
  }

  #drainObserverRecords(schedule = false) {
    if (!this.observer || typeof this.observer.takeRecords !== 'function') return;
    try {
      const records = this.observer.takeRecords();
      if (this.#processMutations(records) && schedule) this.#scheduleFlush();
    } catch {
      // The records are best-effort; cleanup and normal filtering must still proceed.
    }
  }

  #pruneDetachedAndEnforceCap() {
    this.#drainObserverRecords(true);
    for (const [el, record] of this.hiddenElements.entries()) {
      if (!el || el.isConnected === false) {
        this.hiddenElements.delete(el);
        this.#restoreElement(el, record);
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

  #reconcileHiddenElements() {
    for (const [el, record] of this.hiddenElements.entries()) {
      if (!el || el.isConnected === false) {
        this.hiddenElements.delete(el);
        this.#restoreElement(el, record);
        continue;
      }
      const stillMatchesAd = matchesCosmeticAdCandidate(el);
      if (!stillMatchesAd || isProtectedElement(el)) {
        this.hiddenElements.delete(el);
        this.#restoreElement(el, record);
      }
    }
  }

  #hideElement(el) {
    if (!el || el.isConnected === false) return false;
    this.#incDiag('candidateDetected');
    const protection = classifyProtection(el);
    if (protection !== null) {
      this.#incDiag('protectedElementSkipped');
      if (protection === 'protected-self') this.#incDiag('protectedSelfSkipped');
      if (protection === 'protected-ancestor') this.#incDiag('protectedAncestorSkipped');
      if (protection === 'protected-descendant') this.#incDiag('protectedDescendantSkipped');
      return false;
    }
      const existingMarker = el.getAttribute?.(HIDDEN_ATTR);
    if (existingMarker !== null && existingMarker !== undefined) {
      if (this.hiddenElements.has(el) && existingMarker === this.hiddenElements.get(el)?.markerValue) {
        return false;
      }
      this.#incDiag('candidateRejected');
      return false;
    }
    try {
      this.#incDiag('candidateClassified');
      if (!this.hiddenElements.has(el)) {
        if (this.hiddenElements.size >= MAX_HIDDEN_ELEMENTS) {
          this.#pruneDetachedAndEnforceCap();
        }
        this.hiddenElements.set(el, {
          markerValue: this.markerValue,
        });
      }
      const record = this.hiddenElements.get(el);
      el.setAttribute?.(HIDDEN_ATTR, record.markerValue);
      this.elementsHiddenCount += 1;
      this.#incDiag('markerApplied');
      return true;
    } catch {
      return false;
    }
  }

  #restoreElement(el, record) {
    if (!el || !record) return;
    try {
      if (el.getAttribute?.(HIDDEN_ATTR) === record.markerValue) {
        el.removeAttribute?.(HIDDEN_ATTR);
        this.#incDiag('markerRestored');
      }
    } catch {
      // Ignore DOM restore errors on detached elements
    }
  }

  restoreAll() {
    this.#drainObserverRecords(false);
    for (const [el, record] of this.hiddenElements.entries()) {
      this.#restoreElement(el, record);
    }
    this.hiddenElements.clear();
    this.pendingRoots.clear();
  }

  #scanSubtree(root) {
    if (!this.enabled || !root) return;
    this.#incDiag('domScans');
    if (matchesCosmeticAdCandidate(root)) {
      this.#hideElement(root);
    }
    if (typeof root.querySelectorAll === 'function') {
      let adMatches = [];
      try {
        adMatches = root.querySelectorAll(COMBINED_AD_SELECTOR);
      } catch {
        adMatches = [];
      }
      const seen = new Set();
      for (const el of adMatches) {
        seen.add(el);
        this.#hideElement(el);
      }
      let promoMatches = [];
      try {
        promoMatches = root.querySelectorAll(COMBINED_STRUCTURAL_PROMO_SELECTOR);
      } catch {
        promoMatches = [];
      }
      for (const el of promoMatches) {
        if (!seen.has(el) && isStructuralPromoElement(el)) {
          this.#hideElement(el);
        }
      }
      let playerCopyMatches = [];
      try {
        playerCopyMatches = root.querySelectorAll(PLAYER_AD_COPY_CANDIDATE_SELECTOR);
      } catch {
        playerCopyMatches = [];
      }
      for (const el of playerCopyMatches) {
        if (!seen.has(el) && isPlayerAdOverlayElement(el)) this.#hideElement(el);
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
      const roots =
        rawRoots.length <= 1
          ? rawRoots.filter((r) => r && r.isConnected !== false)
          : rawRoots.filter(
              (r, i) =>
                r &&
                r.isConnected !== false &&
                !rawRoots.some(
                  (other, j) => i !== j && other && typeof other.contains === 'function' && other.contains(r)
                )
            );
      for (const root of roots) {
        this.#scanSubtree(root);
      }
    });
  }

  #processMutations(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return false;
    let sawMutation = false;
    for (const mutation of mutations) {
      if (mutation.type === 'characterData' && mutation.target) {
        const parent = mutation.target.parentElement;
        if (parent) this.pendingRoots.add(parent);
        sawMutation = true;
        continue;
      }
      if (mutation.type === 'attributes' && mutation.target) {
        const tracked = this.hiddenElements.get(mutation.target);
        if (tracked && mutation.attributeName === HIDDEN_ATTR) {
          if (mutation.oldValue === tracked.markerValue) {
            this.hiddenElements.delete(mutation.target);
          } else if (mutation.target.getAttribute?.(HIDDEN_ATTR) === tracked.markerValue) {
            // Ignore self-applied marker attribute updates to avoid redundant rescans.
            continue;
          }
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
        if (node && (node.nodeType === 1 || typeof node.querySelectorAll === 'function')) {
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
    if (typeof ObserverCtor !== 'function') return;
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
        'class',
        'id',
        'role',
        'href',
        'data-a-target',
        'data-test-selector',
        'aria-live',
        'aria-modal',
        'src',
        HIDDEN_ATTR,
      ],
    });
  }

  #attachNavigationHooks() {
    if (!this.win || this.navCleanups.length > 0) return;
    const onNavigate = () => {
      if (!this.enabled) return;
      this.#incDiag('navigationReconciliation');
      this.#injectStyles();
      this.#attachObserver();
      const root = this.doc?.body || this.doc?.documentElement;
      if (root) {
        this.pendingRoots.add(root);
        this.#scheduleFlush();
      }
    };
    if (typeof this.win.addEventListener === 'function') {
      this.win.addEventListener('popstate', onNavigate);
      this.win.addEventListener('hashchange', onNavigate);
      this.navCleanups.push(() => {
        this.win.removeEventListener('popstate', onNavigate);
        this.win.removeEventListener('hashchange', onNavigate);
      });
    }
    const hist = this.win.history;
    if (hist && typeof hist.pushState === 'function' && !this.origPushState) {
      this.origPushState = hist.pushState;
      this.origReplaceState = hist.replaceState;
      hist.pushState = (...args) => {
        const ret = this.origPushState.apply(hist, args);
        onNavigate();
        return ret;
      };
      if (typeof this.origReplaceState === 'function') {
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
        this.doc?.removeEventListener?.('DOMContentLoaded', this.pendingDomReady);
      } catch {
        // Ignore cleanup errors
      }
      this.pendingDomReady = null;
    }
    const observer = this.observer;
    if (observer) {
      this.#drainObserverRecords(false);
      this.observer = null;
      this.#incDiag('observerCleanup');
      try {
        observer.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
    this.#incDiag('filterDisabled');
    this.logger?.debug?.('Cosmetic', 'Cosmetic filter disabled', {
      diagnostics: { ...this.diagnostics },
    });
    this.pendingRoots.clear();
    for (const cleanup of this.navCleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.navCleanups = [];
    this.restoreAll();
    this.#removeStyles();
  }
}
