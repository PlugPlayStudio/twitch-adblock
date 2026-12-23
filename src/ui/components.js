const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (key === 'className') {
      node.className = value;
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'dataset' && typeof value === 'object') {
      Object.assign(node.dataset, value);
    } else {
      node.setAttribute(key, String(value));
    }
  }

  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function createIcon(pathData, { size = 15, className = '' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);

  for (const d of Array.isArray(pathData) ? pathData : [pathData]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

export const ICONS = {
  shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'],
  shieldCheck: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'm9 12 2 2 4-4'],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  eye: ['M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z', 'M12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  eyeOff: [
    'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94',
    'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19',
    'M1 1l22 22',
  ],
  copy: ['M9 9h13v13H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
  check: ['M20 6L9 17l-5-5'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  reset: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  palette: [
    'M12 22a10 10 0 1 1 10-10c0 2.5-2 4-4 4h-1.8a1.8 1.8 0 0 0-1.3 3.1c.6.6.6 1.7-.2 2.3A9.8 9.8 0 0 1 12 22z',
    'M7.5 10.5h.01',
    'M10.5 7.5h.01',
    'M14.5 7.5h.01',
  ],
  sliders: ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M2 14h4', 'M10 8h4', 'M18 16h4'],
  server: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h.01', 'M8 17h.01'],
  activity: ['M22 12h-4l-3 9L9 3l-3 9H2'],
  chevronDown: ['m6 9 6 6 6-6'],
};

export function createToggleRow({ id, title, subtitle, checked, disabled = false, tooltip = '', onChange }) {
  const input = el('input', {
    id,
    type: 'checkbox',
    role: 'switch',
    'aria-checked': String(Boolean(checked)),
    disabled: disabled ? 'disabled' : null,
    onChange: (event) => {
      const next = Boolean(event.target.checked);
      input.setAttribute('aria-checked', String(next));
      onChange?.(next);
    },
  });
  input.checked = Boolean(checked);

  const row = el(
    'div',
    {
      className: disabled ? 'ta-row is-disabled' : 'ta-row',
      title: tooltip || null,
    },
    el(
      'div',
      { className: 'ta-row-text' },
      el('label', { className: 'ta-row-title', for: id }, title),
      subtitle ? el('span', { className: 'ta-row-sub' }, subtitle) : null
    ),
    el(
      'label',
      { className: 'ta-switch', for: id },
      input,
      el('span', { className: 'ta-switch-track' }, el('span', { className: 'ta-switch-thumb' }))
    )
  );

  return { row, input };
}

export function createInputRow({
  id,
  label,
  type = 'text',
  placeholder = '',
  value = '',
  disabled = false,
  tooltip = '',
  onCommit,
  toggleReveal = false,
}) {
  const input = el('input', {
    id,
    className: toggleReveal ? 'ta-input has-action' : 'ta-input',
    type,
    placeholder,
    value,
    disabled: disabled ? 'disabled' : null,
    spellcheck: 'false',
    autocomplete: 'off',
    title: tooltip || null,
    onInput: (event) => onCommit?.(event.target.value),
    onChange: (event) => onCommit?.(event.target.value),
  });

  let revealBtn = null;
  if (toggleReveal) {
    let revealed = false;
    revealBtn = el(
      'button',
      {
        type: 'button',
        className: 'ta-input-action',
        title: 'Show / Hide API Key',
        'aria-label': 'Show or hide API key',
        'aria-pressed': 'false',
        onClick: () => {
          revealed = !revealed;
          input.type = revealed ? 'text' : 'password';
          revealBtn.setAttribute('aria-pressed', String(revealed));
          revealBtn.replaceChildren(createIcon(revealed ? ICONS.eyeOff : ICONS.eye, { size: 14 }));
        },
      },
      createIcon(ICONS.eye, { size: 14 })
    );
  }

  const row = el(
    'div',
    { className: disabled ? 'ta-field-row is-disabled' : 'ta-field-row' },
    el('label', { className: 'ta-field-label', for: id }, label),
    el('div', { className: 'ta-input-wrap' }, input, revealBtn)
  );

  return { row, input };
}

export function createSectionLabel(text) {
  return el('div', { className: 'ta-section-label' }, text);
}

/**
 * Creates a reusable empty extension slot container for future roadmap modules
 * (Phase 07 Stream Continuity, Phase 08 Watchdog/Safe Mode, Phase 09 QualityLock).
 * Hidden automatically while empty so no fake/placeholder controls are ever rendered.
 */
export function createExtensionSlot(slotId) {
  const container = el('div', {
    className: 'ta-extension-slot',
    dataset: { slot: slotId },
    hidden: 'hidden',
  });
  return {
    id: slotId,
    element: container,
    mount(node) {
      if (!node) return;
      container.replaceChildren(node);
      container.hidden = false;
    },
    clear() {
      container.replaceChildren();
      container.hidden = true;
    },
  };
}
