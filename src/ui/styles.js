export const PAGE_COSMETIC_STYLES = `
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

export const LIQUID_GLASS_STYLES = `
  :host {
    all: initial;
    position: fixed;
    z-index: 2147483647;

    /* Design Tokens — PlugPlayStudio Liquid Glass 2.0 */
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

  /* Scrollable Body — clean tonal cards (no stacked blur / glass-on-glass) */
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
