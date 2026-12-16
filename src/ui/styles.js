export const PAGE_COSMETIC_STYLES = `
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

export const LIQUID_GLASS_STYLES = `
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
