import fs from 'node:fs';
import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { redactBackendLog } from './redaction.js';
import { ManifestCache } from './cache.js';
import { ProxyPool } from './proxyPool.js';
import {
  TwitchClient,
  ChannelOfflineError,
  AllProxiesUnhealthyError,
} from './twitchClient.js';

const CHANNEL_REGEX = /^[a-z0-9_]{1,25}$/;
const CODECS_REGEX = /^[a-zA-Z0-9,._-]{1,64}$/;

const allowedOrigins = new Set(config.corsOrigins);

const cache = new ManifestCache({
  ttlMs: config.manifestCacheTtlMs,
  staleTtlMs: config.manifestStaleTtlMs,
  maxEntries: config.cacheMaxEntries,
});

const proxyPool = new ProxyPool({
  proxies: config.upstreamProxies,
  cooldownMs: config.proxyCooldownMs,
});

const twitchClient = new TwitchClient({
  proxyPool,
  clientId: config.twitchClientId,
  playerType: config.twitchPlayerType,
  timeoutMs: config.upstreamTimeoutMs,
  maxResponseBytes: config.maxResponseBytes,
});

const defaultCodecs = normalizeCodecs(config.defaultSupportedCodecs);

/**
 * Normalizes comma-separated codec lists (lowercase, deduplicated, sorted)
 * so equivalent requests share a single cache key.
 */
function normalizeCodecs(raw) {
  if (!raw) return '';
  const unique = new Set(
    raw
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );
  return [...unique].sort().join(',');
}

const BACKEND_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '2.0.0';
  } catch {
    return '2.0.0';
  }
})();

let warnedQueryKeyDeprecation = false;

function extractApiKey(req) {
  const headerKey = req.get('X-Api-Key');
  if (headerKey) return headerKey;
  if (config.allowQueryApiKey && typeof req.query.key === 'string' && req.query.key.length > 0) {
    if (!warnedQueryKeyDeprecation) {
      warnedQueryKeyDeprecation = true;
      console.warn(
        '[Server] Deprecation warning: API key passed via ?key= query parameter. ' +
        'Prefer X-Api-Key header and set ALLOW_QUERY_API_KEY=false to disable query auth.'
      );
    }
    return req.query.key;
  }
  return undefined;
}

function isValidApiKey(providedKey) {
  if (!config.apiKey || typeof providedKey !== 'string' || providedKey.length === 0) {
    return false;
  }
  const expectedBuf = Buffer.from(config.apiKey, 'utf8');
  const providedBuf = Buffer.from(providedKey, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key');
    res.setHeader('Access-Control-Expose-Headers', 'X-Cache, X-Proxy-Used');
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
}

function playlistAuthMiddleware(req, res, next) {
  if (!config.requireApiKey) {
    next();
    return;
  }

  if (!isValidApiKey(extractApiKey(req))) {
    res.status(401).json({ error: 'Unauthorized: invalid or missing API key' });
    return;
  }

  next();
}

function healthDetailsAuthMiddleware(req, res, next) {
  if (!config.apiKey) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  if (!isValidApiKey(extractApiKey(req))) {
    res.status(401).json({ error: 'Unauthorized: invalid or missing API key' });
    return;
  }

  next();
}

const playlistRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.rateLimitMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);
app.use(corsMiddleware);

// Keep public /health minimal so internal proxy topology and cache metrics are never leaked.
app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

app.get('/health/details', healthDetailsAuthMiddleware, (_req, res) => {
  res.status(200).json({
    status: 'ok',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    cache: cache.getStats(),
    proxies: proxyPool.getStatus(),
  });
});

app.get('/playlist/:channel.m3u8', playlistRateLimiter, playlistAuthMiddleware, async (req, res) => {
  const { channel } = req.params;

  if (!CHANNEL_REGEX.test(channel)) {
    res.status(400).json({
      error: 'Invalid channel name. Must match ^[a-z0-9_]{1,25}$',
    });
    return;
  }

  let supportedCodecs = defaultCodecs;
  if (req.query.supported_codecs !== undefined) {
    if (typeof req.query.supported_codecs !== 'string' || !CODECS_REGEX.test(req.query.supported_codecs)) {
      res.status(400).json({ error: 'Invalid supported_codecs parameter' });
      return;
    }
    supportedCodecs = normalizeCodecs(req.query.supported_codecs);
  }

  const cacheKey = `${channel}:${supportedCodecs || 'default'}`;

  try {
    // ManifestCache.getOrFetch automatically falls back to a STALE entry (within staleTtlMs)
    // if upstream fetching fails—including when all proxies are in cooldown.
    const { value, cacheStatus } = await cache.getOrFetch(cacheKey, () =>
      twitchClient.fetchCleanManifest(channel, supportedCodecs)
    );

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Cache', cacheStatus);
    res.setHeader('X-Proxy-Used', value.proxyId);
    res.status(200).send(value.manifest);
  } catch (err) {
    if (err instanceof ChannelOfflineError) {
      res.status(404).json({ error: err.message });
      return;
    }

    if (err instanceof AllProxiesUnhealthyError) {
      res.setHeader('Retry-After', String(err.retryAfterSeconds));
      res.status(503).json({ error: err.message });
      return;
    }

    console.error(`[Server] Failed to fetch manifest for "${channel}":`, redactBackendLog(err?.message || 'Unknown error'));
    res.status(502).json({ error: 'Failed to fetch clean manifest from upstream' });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, _req, res, _next) => {
  console.error('[Server] Unhandled error:', redactBackendLog(err?.message || 'Unknown error'));
  res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(config.port, config.host, () => {
  console.log(
    `[Server] Twitch Adblock backend v${BACKEND_VERSION} listening on http://${config.host}:${config.port} ` +
    `(proxies: ${proxyPool.size}, auth: ${config.requireApiKey ? 'enabled' : 'disabled'}, ` +
    `cacheTTL: ${config.manifestCacheTtlMs}ms)`
  );
});

function shutdown(signal) {
  console.log(`[Server] Received ${signal}, shutting down gracefully...`);
  cache.destroy();
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
