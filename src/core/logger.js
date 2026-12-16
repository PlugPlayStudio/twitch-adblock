const PREFIX = '[TwitchAdblock]';

/**
 * Bounded ring-buffer logger for runtime diagnostics and UI debug export.
 */
export class Logger {
  /**
   * @param {object} [options]
   * @param {number} [options.maxEntries]
   * @param {() => boolean} [options.isDebugEnabled]
   */
  constructor({ maxEntries = 300, isDebugEnabled = () => false } = {}) {
    this.maxEntries = maxEntries;
    this.isDebugEnabled = isDebugEnabled;
    this.buffer = [];
  }

  info(scope, message, data) {
    this.#record('INFO', scope, message, data, console.info);
  }

  warn(scope, message, data) {
    this.#record('WARN', scope, message, data, console.warn);
  }

  error(scope, message, data) {
    this.#record('ERROR', scope, message, data, console.error);
  }

  debug(scope, message, data) {
    if (!this.isDebugEnabled()) return;
    this.#record('DEBUG', scope, message, data, console.debug);
  }

  #record(level, scope, message, data, consoleFn) {
    const timestamp = new Date().toISOString();
    const formatted = `${PREFIX}[${level}][${scope}] ${message}`;

    if (data !== undefined) {
      consoleFn(formatted, data);
    } else {
      consoleFn(formatted);
    }

    const entry = {
      timestamp,
      level,
      scope,
      message: data !== undefined ? `${message} ${safeStringify(data)}` : message,
    };

    if (this.buffer.length >= this.maxEntries) {
      this.buffer.shift();
    }
    this.buffer.push(entry);
  }

  getEntries() {
    return [...this.buffer];
  }

  exportText() {
    return this.buffer
      .map((entry) => `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`)
      .join('\n');
  }

  clear() {
    this.buffer.length = 0;
  }
}

function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
