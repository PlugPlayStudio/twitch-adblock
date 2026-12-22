import 'dotenv/config';

const DEFAULT_CORS_ORIGINS = [
  'https://www.twitch.tv',
  'https://player.twitch.tv',
  'https://m.twitch.tv',
];

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer (received "${raw}")`);
  }
  return parsed;
}

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid configuration: ${name} must be a non-negative integer (received "${raw}")`);
  }
  return parsed;
}

function parseBoolean(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  return raw.trim().toLowerCase() === 'true';
}

function parseCsv(raw, fallback = []) {
  if (raw === undefined || raw.trim() === '') return fallback;
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseTrustProxy(raw) {
  if (raw === undefined || raw.trim() === '') return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  const asNum = Number.parseInt(normalized, 10);
  return Number.isFinite(asNum) ? asNum : raw.trim();
}

const requireApiKey = parseBoolean(process.env.REQUIRE_API_KEY, false);
const apiKey = (process.env.API_KEY ?? '').trim();

if (requireApiKey && !apiKey) {
  throw new Error('Invalid configuration: REQUIRE_API_KEY is true, but API_KEY is empty.');
}

export const config = Object.freeze({
  port: parsePositiveInt(process.env.PORT, 8787, 'PORT'),
  host: (process.env.HOST ?? '0.0.0.0').trim(),
  nodeEnv: (process.env.NODE_ENV ?? 'production').trim(),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY ?? '1'),

  requireApiKey,
  apiKey,
  allowQueryApiKey: parseBoolean(process.env.ALLOW_QUERY_API_KEY, true),

  corsOrigins: Object.freeze(parseCsv(process.env.CORS_ORIGINS, DEFAULT_CORS_ORIGINS)),

  rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS'),
  rateLimitMax: parsePositiveInt(process.env.RATE_LIMIT_MAX, 120, 'RATE_LIMIT_MAX'),

  manifestCacheTtlMs: parseNonNegativeInt(process.env.MANIFEST_CACHE_TTL_MS, 1500, 'MANIFEST_CACHE_TTL_MS'),
  manifestStaleTtlMs: parseNonNegativeInt(process.env.MANIFEST_STALE_TTL_MS, 10_000, 'MANIFEST_STALE_TTL_MS'),
  cacheMaxEntries: parsePositiveInt(process.env.CACHE_MAX_ENTRIES, 1000, 'CACHE_MAX_ENTRIES'),

  upstreamProxies: Object.freeze(parseCsv(process.env.UPSTREAM_PROXIES, [])),
  proxyCooldownMs: parsePositiveInt(process.env.PROXY_COOLDOWN_MS, 60_000, 'PROXY_COOLDOWN_MS'),
  upstreamTimeoutMs: parsePositiveInt(process.env.UPSTREAM_TIMEOUT_MS, 5000, 'UPSTREAM_TIMEOUT_MS'),
  maxResponseBytes: parsePositiveInt(process.env.MAX_RESPONSE_BYTES, 2 * 1024 * 1024, 'MAX_RESPONSE_BYTES'),

  twitchClientId: (process.env.TWITCH_CLIENT_ID ?? 'kimne78kx3ncx6brgo4mv6wki5h1ko').trim(),
  twitchPlayerType: (process.env.TWITCH_PLAYER_TYPE ?? 'site').trim(),
  defaultSupportedCodecs: (process.env.DEFAULT_SUPPORTED_CODECS ?? 'av1,h265,h264').trim(),
});
