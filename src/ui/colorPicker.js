/**
 * PlugPlayStudio Liquid Glass UI 2.0 — Accessible Accent Color Picker.
 *
 * Features:
 * - Closed by default; opened strictly by user interaction.
 * - 2D Saturation/Brightness field (pointer + keyboard arrows).
 * - Hue slider (0-360), RGB sliders + numeric inputs (0-255), HEX input with validation.
 * - Refined presets, isolated Shadow-DOM live preview, Save / Cancel / Reset actions.
 */

import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_HEX,
  clamp,
  hexToRgb,
  hsvToRgb,
  normalizeHex,
  rgbToHex,
  rgbToHsv,
} from './theme.js';
import { ICONS, createIcon, el } from './components.js';

export function createColorPicker({ initialColor = DEFAULT_ACCENT_HEX, onPreview, onSave, onCancel, onReset }) {
  let savedHex = normalizeHex(initialColor) || DEFAULT_ACCENT_HEX;
  let hsv = rgbToHsv(hexToRgb(savedHex));
  let isOpen = false;
  let draggingSv = false;

  const currentHex = () => rgbToHex(hsvToRgb(hsv));

  // Trigger Row (Accent Color Button)
  const triggerSwatch = el('span', { className: 'ta-accent-swatch', 'aria-hidden': 'true' });
  const triggerHexLabel = el('span', { className: 'ta-accent-hex' }, savedHex.toUpperCase());
  const triggerBtn = el(
    'button',
    {
      type: 'button',
      id: 'ta-accent-trigger',
      className: 'ta-accent-trigger',
      'aria-expanded': 'false',
      'aria-controls': 'ta-color-picker-drawer',
      title: 'Accent color customization',
      onClick: () => setOpen(!isOpen),
    },
    triggerSwatch,
    triggerHexLabel,
    createIcon(ICONS.chevronDown, { size: 13, className: 'ta-accent-chevron' })
  );

  const triggerRow = el(
    'div',
    { className: 'ta-row' },
    el(
      'div',
      { className: 'ta-row-text' },
      el('label', { className: 'ta-row-title', for: 'ta-accent-trigger' }, 'Accent Color'),
      el('span', { className: 'ta-row-sub' }, 'Personalize controls without affecting video')
    ),
    triggerBtn
  );

  // 2D Saturation / Brightness Field
  const svThumb = el('span', { className: 'ta-cp-sv-thumb', 'aria-hidden': 'true' });
  const svField = el(
    'div',
    {
      className: 'ta-cp-sv',
      tabindex: '0',
      role: 'slider',
      'aria-label': 'Saturation and brightness',
      'aria-valuetext': '',
    },
    el('div', { className: 'ta-cp-sv-white' }),
    el('div', { className: 'ta-cp-sv-black' }),
    svThumb
  );

  const updateSvFromPointer = (event) => {
    const rect = svField.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    hsv.s = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    hsv.v = clamp(1 - (event.clientY - rect.top) / rect.height, 0, 1);
    syncControls({ emitPreview: true });
  };

  svField.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    draggingSv = true;
    svField.setPointerCapture(event.pointerId);
    updateSvFromPointer(event);
  });
  svField.addEventListener('pointermove', (event) => {
    if (!draggingSv) return;
    updateSvFromPointer(event);
  });
  const endSvDrag = (event) => {
    if (!draggingSv) return;
    draggingSv = false;
    if (svField.hasPointerCapture(event.pointerId)) {
      svField.releasePointerCapture(event.pointerId);
    }
  };
  svField.addEventListener('pointerup', endSvDrag);
  svField.addEventListener('pointercancel', endSvDrag);
  svField.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 0.1 : 0.03;
    if (event.key === 'ArrowLeft') hsv.s = clamp(hsv.s - step, 0, 1);
    else if (event.key === 'ArrowRight') hsv.s = clamp(hsv.s + step, 0, 1);
    else if (event.key === 'ArrowUp') hsv.v = clamp(hsv.v + step, 0, 1);
    else if (event.key === 'ArrowDown') hsv.v = clamp(hsv.v - step, 0, 1);
    else return;
    event.preventDefault();
    syncControls({ emitPreview: true });
  });

  // Hue Slider
  const hueInput = el('input', {
    id: 'ta-cp-hue',
    type: 'range',
    className: 'ta-cp-slider ta-cp-hue',
    min: '0',
    max: '360',
    step: '1',
    'aria-label': 'Hue',
    onInput: (event) => {
      hsv.h = clamp(Number(event.target.value) || 0, 0, 360);
      syncControls({ emitPreview: true });
    },
  });

  // RGB Sliders + Numeric Inputs
  const rgbControls = ['r', 'g', 'b'].map((channel) => {
    const label = channel.toUpperCase();
    const range = el('input', {
      type: 'range',
      className: 'ta-cp-slider ta-cp-rgb-range',
      min: '0',
      max: '255',
      step: '1',
      'aria-label': `${label} value`,
      onInput: (event) => {
        const rgb = hsvToRgb(hsv);
        rgb[channel] = clamp(Number(event.target.value) || 0, 0, 255);
        hsv = rgbToHsv(rgb);
        syncControls({ emitPreview: true });
      },
    });
    const num = el('input', {
      type: 'number',
      className: 'ta-cp-num',
      min: '0',
      max: '255',
      step: '1',
      'aria-label': `${label} numeric input`,
      onInput: (event) => {
        const parsed = Number(event.target.value);
        if (!Number.isFinite(parsed)) return;
        const rgb = hsvToRgb(hsv);
        rgb[channel] = clamp(Math.round(parsed), 0, 255);
        hsv = rgbToHsv(rgb);
        syncControls({ emitPreview: true, skipNumeric: channel });
      },
    });
    const row = el(
      'div',
      { className: 'ta-cp-rgb-row' },
      el('span', { className: 'ta-cp-rgb-label' }, label),
      range,
      num
    );
    return { channel, range, num, row };
  });

  // HEX Input
  const hexInput = el('input', {
    id: 'ta-cp-hex',
    type: 'text',
    className: 'ta-input ta-cp-hex-input',
    maxlength: '7',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'HEX color code',
    placeholder: '#0A84FF',
    onInput: (event) => {
      const valid = normalizeHex(event.target.value);
      hexInput.classList.toggle('is-invalid', Boolean(event.target.value.trim()) && !valid);
      if (valid) {
        hsv = rgbToHsv(hexToRgb(valid));
        syncControls({ emitPreview: true, skipHex: true });
      }
    },
  });

  // Live Preview Chip
  const previewChip = el('span', { className: 'ta-cp-preview-chip' }, 'Preview');

  // Preset Swatches
  const presetBtns = ACCENT_PRESETS.map((preset) => {
    const dot = el('span', { className: 'ta-cp-preset-dot' });
    if (dot?.style) dot.style.background = preset.hex;
    return el(
      'button',
      {
        type: 'button',
        className: 'ta-cp-preset',
        title: `${preset.label} (${preset.hex.toUpperCase()})`,
        'aria-label': `Preset ${preset.label}`,
        dataset: { hex: preset.hex },
        onClick: () => {
          hsv = rgbToHsv(hexToRgb(preset.hex));
          hexInput.classList.remove('is-invalid');
          syncControls({ emitPreview: true });
        },
      },
      dot
    );
  });

  // Action Buttons
  const saveBtn = el(
    'button',
    {
      type: 'button',
      className: 'ta-btn ta-btn-primary',
      onClick: () => {
        savedHex = currentHex();
        syncControls({ emitPreview: false });
        onSave?.(savedHex);
        setOpen(false);
      },
    },
    'Save Color'
  );

  const cancelBtn = el(
    'button',
    {
      type: 'button',
      className: 'ta-btn',
      onClick: () => {
        hsv = rgbToHsv(hexToRgb(savedHex));
        hexInput.classList.remove('is-invalid');
        syncControls({ emitPreview: true });
        onCancel?.(savedHex);
        setOpen(false);
      },
    },
    'Cancel'
  );

  const resetBtn = el(
    'button',
    {
      type: 'button',
      className: 'ta-btn ta-cp-reset-btn',
      onClick: () => {
        hsv = rgbToHsv(hexToRgb(DEFAULT_ACCENT_HEX));
        savedHex = DEFAULT_ACCENT_HEX;
        hexInput.classList.remove('is-invalid');
        syncControls({ emitPreview: false });
        onReset?.(DEFAULT_ACCENT_HEX);
      },
    },
    'Reset to Default'
  );

  const drawer = el(
    'div',
    {
      id: 'ta-color-picker-drawer',
      className: 'ta-cp-drawer',
      hidden: 'hidden',
    },
    svField,
    el(
      'div',
      { className: 'ta-cp-hue-row' },
      el('label', { className: 'ta-cp-mini-label', for: 'ta-cp-hue' }, 'Hue'),
      hueInput
    ),
    el('div', { className: 'ta-cp-rgb-list' }, ...rgbControls.map((c) => c.row)),
    el(
      'div',
      { className: 'ta-cp-hex-row' },
      el('label', { className: 'ta-cp-mini-label', for: 'ta-cp-hex' }, 'HEX'),
      hexInput,
      previewChip
    ),
    el('div', { className: 'ta-cp-presets', role: 'group', 'aria-label': 'Color presets' }, ...presetBtns),
    el('div', { className: 'ta-cp-actions' }, saveBtn, cancelBtn, resetBtn)
  );

  const root = el('div', { className: 'ta-cp-container' }, triggerRow, drawer);

  function syncControls({ emitPreview = false, skipHex = false, skipNumeric = null } = {}) {
    const hex = currentHex();
    const rgb = hsvToRgb(hsv);
    const pureHueHex = rgbToHex(hsvToRgb({ h: hsv.h, s: 1, v: 1 }));

    svField.style.backgroundColor = pureHueHex;
    svThumb.style.left = `${(hsv.s * 100).toFixed(2)}%`;
    svThumb.style.top = `${((1 - hsv.v) * 100).toFixed(2)}%`;
    svThumb.style.backgroundColor = hex;
    svField.setAttribute('aria-valuetext', `Saturation ${Math.round(hsv.s * 100)}%, Brightness ${Math.round(hsv.v * 100)}%`);

    hueInput.value = String(Math.round(hsv.h));

    for (const ctrl of rgbControls) {
      ctrl.range.value = String(rgb[ctrl.channel]);
      if (skipNumeric !== ctrl.channel) {
        ctrl.num.value = String(rgb[ctrl.channel]);
      }
    }

    if (!skipHex) {
      hexInput.value = hex.toUpperCase();
      hexInput.classList.remove('is-invalid');
    }

    triggerSwatch.style.backgroundColor = isOpen ? hex : savedHex;
    triggerHexLabel.textContent = (isOpen ? hex : savedHex).toUpperCase();
    previewChip.style.backgroundColor = hex;

    for (const btn of presetBtns) {
      btn.classList.toggle('is-active', btn.dataset.hex === hex);
    }

    if (emitPreview) {
      onPreview?.(hex);
    }
  }

  function setOpen(nextOpen) {
    isOpen = Boolean(nextOpen);
    drawer.hidden = !isOpen;
    root.classList.toggle('is-open', isOpen);
    triggerBtn.setAttribute('aria-expanded', String(isOpen));
    if (!isOpen) {
      hsv = rgbToHsv(hexToRgb(savedHex));
      onCancel?.(savedHex);
    }
    syncControls({ emitPreview: false });
  }

  function setSavedColor(hex) {
    const normalized = normalizeHex(hex) || DEFAULT_ACCENT_HEX;
    savedHex = normalized;
    if (!isOpen) {
      hsv = rgbToHsv(hexToRgb(savedHex));
    }
    syncControls({ emitPreview: false });
  }

  syncControls({ emitPreview: false });

  return {
    root,
    triggerBtn,
    drawer,
    isOpen: () => isOpen,
    setOpen,
    setSavedColor,
  };
}
