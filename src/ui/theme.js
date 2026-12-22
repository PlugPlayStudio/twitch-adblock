/**
 * PlugPlayStudio Liquid Glass UI 2.0 — Theme, Color Math & Design Tokens.
 *
 * Pure, zero-dependency color utilities isolated strictly to Shadow-DOM
 * custom properties so page content and video colors are never affected.
 */

export const DEFAULT_ACCENT_HEX = '#0a84ff';

export const ACCENT_PRESETS = Object.freeze([
  Object.freeze({ id: 'ocean', label: 'Ocean Blue', hex: '#0a84ff' }),
  Object.freeze({ id: 'indigo', label: 'Indigo', hex: '#5e5ce6' }),
  Object.freeze({ id: 'teal', label: 'Teal', hex: '#30b0c7' }),
  Object.freeze({ id: 'emerald', label: 'Emerald', hex: '#30d158' }),
  Object.freeze({ id: 'amber', label: 'Amber', hex: '#ff9f0a' }),
  Object.freeze({ id: 'graphite', label: 'Graphite', hex: '#8e8e93' }),
]);

export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function normalizeHex(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^[0-9a-f]{6}$/.test(trimmed)) return `#${trimmed}`;
  if (/^#?[0-9a-f]{3}$/.test(trimmed)) {
    const raw = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
  }
  return null;
}

export function hexToRgb(hex) {
  const normalized = normalizeHex(hex) || DEFAULT_ACCENT_HEX;
  const value = parseInt(normalized.slice(1), 16);
  return {
    r: (value >> 16) & 255,
    g: (value >> 8) & 255,
    b: value & 255,
  };
}

export function rgbToHex({ r, g, b }) {
  const toByte = (n) => clamp(Math.round(Number(n) || 0), 0, 255).toString(16).padStart(2, '0');
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

export function rgbToHsv({ r, g, b }) {
  const rn = clamp(r, 0, 255) / 255;
  const gn = clamp(g, 0, 255) / 255;
  const bn = clamp(b, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta !== 0) {
    if (max === rn) h = ((gn - bn) / delta) % 6;
    else if (max === gn) h = (bn - rn) / delta + 2;
    else h = (rn - gn) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }

  const s = max === 0 ? 0 : delta / max;
  const v = max;
  return { h, s, v };
}

export function hsvToRgb({ h, s, v }) {
  const hh = ((Number(h) % 360) + 360) % 360;
  const ss = clamp(Number(s) || 0, 0, 1);
  const vv = clamp(Number(v) || 0, 0, 1);
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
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
    b: Math.round((b1 + m) * 255),
  };
}

export function getRelativeLuminance({ r, g, b }) {
  const convert = (channel) => {
    const s = clamp(channel, 0, 255) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * convert(r) + 0.7152 * convert(g) + 0.0722 * convert(b);
}

export function getContrastRatio(hexA, hexB) {
  const lumA = getRelativeLuminance(hexToRgb(hexA));
  const lumB = getRelativeLuminance(hexToRgb(hexB));
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Picks crisp foreground text color (#0b0d12 or #ffffff) against an accent surface.
 */
export function getAccessibleOnAccentColor(hex) {
  const whiteContrast = getContrastRatio(hex, '#ffffff');
  const darkContrast = getContrastRatio(hex, '#0b0d12');
  return darkContrast > whiteContrast ? '#0b0d12' : '#ffffff';
}

export function buildAccentTokens(hex) {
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
    onAccent,
  };
}

/**
 * Applies theme CSS custom properties and accessibility flags strictly on the
 * Shadow DOM host element — never modifies document or <video> styles.
 */
export function applyThemeTokens(hostEl, { accentColor, performanceMode = false, reducedMotion = false } = {}) {
  if (!hostEl?.style?.setProperty) return buildAccentTokens(accentColor);
  const tokens = buildAccentTokens(accentColor);
  hostEl.style.setProperty('--ta-accent', tokens.hex);
  hostEl.style.setProperty('--ta-accent-rgb', tokens.rgbString);
  hostEl.style.setProperty('--ta-accent-soft', tokens.soft);
  hostEl.style.setProperty('--ta-accent-border', tokens.border);
  hostEl.style.setProperty('--ta-accent-glow', tokens.glow);
  hostEl.style.setProperty('--ta-accent-ring', tokens.ring);
  hostEl.style.setProperty('--ta-on-accent', tokens.onAccent);

  if (performanceMode) hostEl.setAttribute?.('data-performance-mode', 'true');
  else hostEl.removeAttribute?.('data-performance-mode');

  if (reducedMotion) hostEl.setAttribute?.('data-reduced-motion', 'true');
  else hostEl.removeAttribute?.('data-reduced-motion');

  return tokens;
}
