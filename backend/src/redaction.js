const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_REGEX =
  /^(?:authorization|x-api-key|api[-_]?key|apikey|proxy[-_]?api[-_]?key|proxyApiKey|token|access[-_]?token|oauth|sig|signature|cookie|set-cookie|secret|password|session|session[-_]?id|auth|key|did|uid|aid|sid|tcor|pid|device[-_]?id|user[-_]?id|request[-_]?id|correlation[-_]?id|trace[-_]?id|distinct[-_]?id)$/i;

const SENSITIVE_PARAM_REGEX =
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

function redactStringLog(text, depth = 0) {
  return text
    .replace(URL_CREDENTIALS_REGEX, `$1${REDACTED}@`)
    .replace(URL_MATCH_REGEX, redactSingleUrl)
    .replace(RELATIVE_PLAYLIST_TOKEN_REGEX, `$1${REDACTED}$3`)
    .replace(QUERY_PARAM_REGEX, (full, sep, rawName, rawValue) => {
      if (matchesWithBoundedDecode(rawName, SENSITIVE_PARAM_REGEX, MAX_DECODE_DEPTH, true)) {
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
          const redactedCandidate = redactStringLog(candidate, step);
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
    .replace(BEARER_OAUTH_REGEX, `$1 ${REDACTED}`);
}

function redactJsonValue(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactStringLog(value);
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactJsonValue(val);
    }
  }
  return out;
}

/**
 * Heuristic redaction for backend error/diagnostic log strings.
 * Uses structured JSON traversal when the input is valid JSON, with safe fallback
 * to string-based redaction for plain log messages or malformed JSON.
 * Importing this module has no side effects (does not start a server or network I/O).
 * @param {string} text
 * @returns {string}
 */
export function redactBackendLog(text) {
  if (typeof text !== 'string') return '';
  try {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          return JSON.stringify(redactJsonValue(parsed));
        }
      } catch {
        // Fall back to string-based redaction on invalid JSON
      }
    }
    return redactStringLog(text);
  } catch {
    return '[REDACTION_ERROR]';
  }
}
