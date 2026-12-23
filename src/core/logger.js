const PREFIX = '[TwitchAdblock]';
const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_REGEX =
  /^(authorization|x-api-key|api[-_]?key|proxy[-_]?api[-_]?key|token|access[-_]?token|oauth|sig|signature|cookie|set-cookie|secret|password|session|session[-_]?id|key|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)$/i;

const SENSITIVE_PARAM_NAME_REGEX =
  /^(?:token|sig|signature|key|api[-_]?key|apikey|access[-_]?token|oauth|session|session[-_]?id|auth|secret|password|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)$/i;

const URL_MATCH_REGEX = /https?:\/\/[^\s"'<>]+/gi;
const URL_CREDENTIALS_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g;
const RELATIVE_PLAYLIST_TOKEN_REGEX = /(\/v1\/playlist\/)([^/?#\s"']+?)(\.m3u8)?(?=[?#\s"']|$)/gi;
const SENSITIVE_PATH_PREFIX_REGEX =
  /^(?:did|uid|aid|sid|tcor|pid|user|users|user[-_]?id|device[-_]?id|session|session[-_]?id|token|auth|key|secret|sig|signature)$/i;
const PATH_KEY_VALUE_SECRET_REGEX =
  /(?:^|[;,&])(?:token|sig|signature|key|api[-_]?key|apikey|access[-_]?token|oauth|session|session[-_]?id|auth|secret|password|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)=/i;
const QUERY_PARAM_REGEX = /([?&#])([^=&#\s"']+)=([^&#\s"']*)/g;
const JSON_SECRET_KEY_REGEX =
  /(["'](?:Cookie|Set-Cookie|Authorization|X-Api-Key|api[-_]?key|proxy[-_]?api[-_]?key|proxyApiKey|token|access[-_]?token|oauth|sig|signature|secret|password|session[-_]?id|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)["']\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi;
const COOKIE_HEADER_REGEX = /\b((?:Cookie|Set-Cookie)\s*[:=]\s*)([^\r\n]+)/gi;
const HEADER_SECRET_REGEX =
  /\b((?:Authorization|X-Api-Key)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]+)/gi;
const BEARER_OAUTH_REGEX = /\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const LOCAL_USER_PATH_REGEX = /((?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/))([^\\/\s"')]+)(?=[\\/\s"')])/gi;
const EXTENSION_ORIGIN_ID_REGEX = /\b((?:chrome|moz|safari-web)-extension:\/\/)([^/\s:"')]+)/gi;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_CANDIDATE_REGEX =
  /(?<![A-Za-z0-9/_.-])((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?![0-9.])/g;
const IPV6_BRACKETED_REGEX = /\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?:%[A-Za-z0-9._-]+)?\]/g;
const IPV6_FULL_REGEX =
  /(?<![0-9a-fA-F:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*|(?:[0-9a-fA-F]{1,4}:){1,7}:|::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4})(?![0-9a-fA-F:])/g;

/**
 * Heuristic redaction of sensitive tokens, credentials, headers, and URL parameters.
 * Note: Heuristic log redaction is defense-in-depth and cannot guarantee detection of
 * every conceivable secret format.
 * @param {string} input
 * @returns {string}
 */
function redactSingleUrl(rawUrl) {
  const qIdx = rawUrl.search(/[?#]/);
  const base = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const suffix = qIdx === -1 ? '' : rawUrl.slice(qIdx);

  const match = base.match(/^(https?:\/\/)([^/]+)(.*)$/i);
  if (!match) return rawUrl;

  const scheme = match[1];
  const authority = match[2].replace(/^([^@\s]+):([^@\s]+)@/, `${REDACTED}@`);
  const path = match[3];

  const segments = path.split('/');
  const redactedSegments = segments.map((seg, idx) => {
    if (!seg || seg === REDACTED) return seg;

    const isV1PlaylistPayload =
      idx >= 2 &&
      segments[idx - 2]?.toLowerCase() === 'v1' &&
      segments[idx - 1]?.toLowerCase() === 'playlist';

    const extMatch = seg.match(/(\.(?:m3u8|ts|m4s))$/i);
    const ext = extMatch ? extMatch[1] : '';
    const stem = ext ? seg.slice(0, -ext.length) : seg;

    if (stem === REDACTED) return seg;

    const decoded = decodeBounded(stem, MAX_DECODE_DEPTH, false);

    const prevSegment = idx >= 1 ? segments[idx - 1] || '' : '';
    const isAfterSensitivePrefix =
      idx >= 1 &&
      matchesWithBoundedDecode(prevSegment, SENSITIVE_PATH_PREFIX_REGEX, MAX_DECODE_DEPTH, false);

    const isSensitive =
      isV1PlaylistPayload ||
      isAfterSensitivePrefix ||
      stem.length >= 32 ||
      decoded.length >= 32 ||
      PATH_KEY_VALUE_SECRET_REGEX.test(decoded);

    return isSensitive ? `${REDACTED}${ext}` : seg;
  });

  return `${scheme}${authority}${redactedSegments.join('/')}${suffix}`;
}

const MAX_DECODE_DEPTH = 3;

function decodeBounded(value, maxDepth = MAX_DECODE_DEPTH, plusAsSpace = false) {
  let current = value;
  for (let i = 0; i < maxDepth; i++) {
    let next;
    try {
      next = decodeURIComponent(plusAsSpace ? current.replace(/\+/g, ' ') : current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

function matchesWithBoundedDecode(value, regex, maxDepth = MAX_DECODE_DEPTH, plusAsSpace = false) {
  if (!value) return false;
  if (regex.test(value)) return true;
  let current = value;
  for (let i = 0; i < maxDepth; i++) {
    let next;
    try {
      next = decodeURIComponent(plusAsSpace ? current.replace(/\+/g, ' ') : current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
    if (regex.test(current)) return true;
  }
  return false;
}

function redactStringInternal(input, depth = 0) {
  if (typeof input !== 'string' || input.length === 0) return input;
  return input
    .replace(URL_CREDENTIALS_REGEX, `$1${REDACTED}@`)
    .replace(URL_MATCH_REGEX, redactSingleUrl)
    .replace(RELATIVE_PLAYLIST_TOKEN_REGEX, `$1${REDACTED}$3`)
    .replace(QUERY_PARAM_REGEX, (full, sep, rawName, rawValue) => {
      if (matchesWithBoundedDecode(rawName, SENSITIVE_PARAM_NAME_REGEX, MAX_DECODE_DEPTH, true)) {
        return `${sep}${rawName}=${REDACTED}`;
      }
      if (rawValue && rawValue !== REDACTED && depth < MAX_DECODE_DEPTH) {
        let candidate = rawValue;
        for (let step = depth + 1; step <= MAX_DECODE_DEPTH; step++) {
          let next;
          try {
            next = decodeURIComponent(candidate.replace(/\+/g, ' '));
          } catch {
            break;
          }
          if (next === candidate) break;
          candidate = next;
          const redactedCandidate = redactStringInternal(candidate, step);
          if (redactedCandidate !== candidate) {
            return `${sep}${rawName}=${REDACTED}`;
          }
        }
      }
      return full;
    })
    .replace(JSON_SECRET_KEY_REGEX, `$1"${REDACTED}"`)
    .replace(COOKIE_HEADER_REGEX, `$1${REDACTED}`)
    .replace(HEADER_SECRET_REGEX, `$1${REDACTED}`)
    .replace(BEARER_OAUTH_REGEX, `$1 ${REDACTED}`)
    .replace(LOCAL_USER_PATH_REGEX, `$1${REDACTED}`)
    .replace(EXTENSION_ORIGIN_ID_REGEX, `$1${REDACTED}`)
    .replace(EMAIL_REGEX, REDACTED)
    .replace(IPV6_BRACKETED_REGEX, `[${REDACTED}]`)
    .replace(IPV6_FULL_REGEX, REDACTED)
    .replace(IPV4_CANDIDATE_REGEX, REDACTED);
}

export function redactString(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  const trimmed = input.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return JSON.stringify(redactInner(parsed, new WeakSet()));
      }
    } catch {
      // Fall back to string-based redaction on invalid JSON
    }
  }
  return redactStringInternal(input, 0);
}

function redactInner(value, seen) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') return redactString(value);
  if (t === 'number' || t === 'boolean' || t === 'bigint') return value;
  if (t === 'symbol' || t === 'function') return String(value);

  if (value instanceof URL) {
    return redactString(value.href);
  }

  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      message: redactString(String(value.message ?? '')),
      ...(typeof value.stack === 'string' ? { stack: redactString(value.stack) } : {}),
    };
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactInner(item, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactInner(val, seen);
    }
  }
  return out;
}

/**
 * Fail-safe redaction wrapper for arbitrary log payloads.
 * Never throws and never leaks unredacted data on redaction failure.
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactSensitiveData(value) {
  try {
    return redactInner(value, new WeakSet());
  } catch {
    return '[REDACTION_ERROR]';
  }
}

/**
 * Bounded ring-buffer logger for runtime diagnostics and UI debug export.
 * All messages and payloads are redacted prior to console output, storage, and export.
 */
export class Logger {
  /**
   * @param {object} [options]
   * @param {number} [options.maxEntries]
   * @param {number} [options.maxBytes]
   * @param {() => boolean} [options.isDebugEnabled]
   */
  constructor({ maxEntries = 2000, maxBytes = 4 * 1024 * 1024, isDebugEnabled = () => false } = {}) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 2000;
    this.maxBytes = Number.isFinite(maxBytes) ? Math.max(1024, Math.floor(maxBytes)) : 4 * 1024 * 1024;
    this.bufferBytes = 0;
    this.isDebugEnabled = isDebugEnabled;
    this.buffer = [];
    this.droppedEntries = 0;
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
    const safeScope = redactString(String(scope ?? 'Core'));
    const safeMessage = redactString(String(message ?? ''));
    const safeData = data !== undefined ? redactSensitiveData(data) : undefined;
    const formatted = `${PREFIX}[${level}][${safeScope}] ${safeMessage}`;

    if (safeData !== undefined) {
      consoleFn(formatted, safeData);
    } else {
      consoleFn(formatted);
    }

    const entry = {
      timestamp,
      level,
      scope: safeScope,
      message: safeData !== undefined ? `${safeMessage} ${safeStringify(safeData)}` : safeMessage,
    };

    const storedLine = `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`;
    const entryBytes = new TextEncoder().encode(storedLine).byteLength;
    if (entryBytes > this.maxBytes) {
      this.droppedEntries += 1;
      return;
    }
    while (this.buffer.length >= this.maxEntries || this.bufferBytes + entryBytes > this.maxBytes) {
      const removed = this.buffer.shift();
      if (!removed) break;
      this.bufferBytes -= new TextEncoder().encode(
        `${removed.timestamp} [${removed.level}][${removed.scope}] ${removed.message}`,
      ).byteLength;
      this.droppedEntries += 1;
    }
    this.buffer.push(entry);
    this.bufferBytes += entryBytes;
  }

  getEntries() {
    return [...this.buffer];
  }

  exportText() {
    return this.buffer
      .map((entry) => `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`)
      .join('\n');
  }

  exportDiagnosticReport({ version = 'unknown', buildId = 'unknown', browser = 'unknown', manager = 'not exposed' } = {}) {
    const entries = this.getEntries();
    const timestamps = entries.map((entry) => entry.timestamp).filter(Boolean).sort();
    const start = timestamps[0] ?? 'keine Einträge';
    const end = timestamps.at(-1) ?? 'keine Einträge';
    const header = [
      '[Twitch Adblock – Debug-Logbericht]',
      `Produktversion: ${redactString(String(version))}`,
      `Build-Kennung: ${redactString(String(buildId))}`,
      `Browser: ${redactString(String(browser))}`,
      `Userscript-Manager: ${redactString(String(manager))}`,
      `Kopiert am: ${new Date().toISOString()}`,
      `Protokollzeitraum: ${start} bis ${end}`,
      `Gespeicherte Einträge: ${entries.length}`,
      `Gespeicherte Logdaten: ${this.bufferBytes} Bytes / ${this.maxBytes} Bytes (maximal ${this.maxEntries} Einträge)`,
      `Verworfene ältere Einträge: ${this.droppedEntries}`,
      '--- Logs (chronologisch; DEBUG nur bei aktiviertem Debug Logging) ---',
    ];
    return [...header, ...entries.map((entry) => `${entry.timestamp} [${entry.level}][${entry.scope}] ${entry.message}`)].join('\n');
  }

  clear() {
    this.buffer.length = 0;
    this.bufferBytes = 0;
  }
}

function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '[Unserializable]';
  }
}
