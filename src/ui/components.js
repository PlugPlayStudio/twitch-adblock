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
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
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
};

export function createToggleRow({ id, title, subtitle, checked, onChange }) {
  const input = el('input', {
    id,
    type: 'checkbox',
    onChange: (event) => onChange(event.target.checked),
  });
  input.checked = Boolean(checked);

  const row = el(
    'div',
    { className: 'ta-row' },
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

export function createInputRow({ id, label, type = 'text', placeholder = '', value = '', onCommit, toggleReveal = false }) {
  const input = el('input', {
    id,
    className: toggleReveal ? 'ta-input has-action' : 'ta-input',
    type,
    placeholder,
    value,
    spellcheck: 'false',
    autocomplete: 'off',
    onInput: (event) => onCommit(event.target.value),
    onChange: (event) => onCommit(event.target.value),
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
        onClick: () => {
          revealed = !revealed;
          input.type = revealed ? 'text' : 'password';
          revealBtn.replaceChildren(createIcon(revealed ? ICONS.eyeOff : ICONS.eye, { size: 14 }));
        },
      },
      createIcon(ICONS.eye, { size: 14 })
    );
  }

  const row = el(
    'div',
    { className: 'ta-field-row' },
    el('label', { className: 'ta-field-label', for: id }, label),
    el('div', { className: 'ta-input-wrap' }, input, revealBtn)
  );

  return { row, input };
}

export function createSectionLabel(text) {
  return el('div', { className: 'ta-section-label' }, text);
}
