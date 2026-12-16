import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

function redactProxyUrl(parsedUrl) {
  const authPrefix = parsedUrl.username ? '***@' : '';
  return `${parsedUrl.protocol}//${authPrefix}${parsedUrl.host}`;
}

function createAgent(type, rawUrl) {
  if (type === 'direct') {
    return new https.Agent({ keepAlive: true, maxSockets: 64 });
  }
  if (type === 'socks5') {
    return new SocksProxyAgent(rawUrl, { keepAlive: true });
  }
  return new HttpsProxyAgent(rawUrl, { keepAlive: true });
}

/**
 * Manages upstream proxy rotation, cooldowns (circuit-breaking), and agent reuse.
 */
export class ProxyPool {
  /**
   * @param {object} options
   * @param {readonly string[]} options.proxies Comma-separated proxy URLs from env.
   * @param {number} options.cooldownMs Cooldown duration when a proxy fails or serves ads.
   */
  constructor({ proxies = [], cooldownMs = 60_000 } = {}) {
    this.cooldownMs = cooldownMs;
    this.cursor = 0;
    this.entries = [];
    this.byId = new Map();

    if (proxies.length === 0) {
      this.#registerEntry({
        id: 'direct',
        type: 'direct',
        label: 'direct',
        url: null,
        agent: createAgent('direct', null),
      });
      return;
    }

    proxies.forEach((rawUrl, index) => {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        console.warn(`[ProxyPool] Ignoring invalid proxy URL at index ${index}`);
        return;
      }

      if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
        console.warn(`[ProxyPool] Ignoring unsupported proxy protocol "${parsed.protocol}" at index ${index}`);
        return;
      }

      const type = parsed.protocol.startsWith('socks5') ? 'socks5' : parsed.protocol.replace(':', '');
      this.#registerEntry({
        id: `proxy-${index + 1}`,
        type,
        label: redactProxyUrl(parsed),
        url: rawUrl,
        agent: createAgent(type, rawUrl),
      });
    });

    if (this.entries.length === 0) {
      throw new Error('UPSTREAM_PROXIES was provided, but no valid HTTP/HTTPS/SOCKS5 proxy URLs were found.');
    }
  }

  #registerEntry({ id, type, label, url, agent }) {
    const entry = {
      id,
      type,
      label,
      url,
      agent,
      unhealthyUntil: 0,
      lastError: null,
      lastFailureAt: null,
      lastSuccessAt: null,
      successes: 0,
      failures: 0,
    };
    this.entries.push(entry);
    this.byId.set(id, entry);
  }

  /**
   * Returns the total number of configured upstream entries.
   */
  get size() {
    return this.entries.length;
  }

  /**
   * Picks the next healthy proxy in round-robin order, skipping any in cooldown.
   * Returns null if all configured proxies are currently unhealthy.
   * @param {Set<string>} [excludeIds]
   */
  getNextHealthy(excludeIds = new Set()) {
    const now = Date.now();
    const count = this.entries.length;

    for (let offset = 0; offset < count; offset += 1) {
      const idx = (this.cursor + offset) % count;
      const entry = this.entries[idx];

      if (excludeIds.has(entry.id)) continue;
      if (now >= entry.unhealthyUntil) {
        this.cursor = (idx + 1) % count;
        return entry;
      }
    }

    return null;
  }

  /**
   * Returns remaining ms until the earliest cooldown expires (0 if at least one is healthy).
   */
  getEarliestRecoveryMs() {
    const now = Date.now();
    let earliest = Infinity;

    for (const entry of this.entries) {
      if (now >= entry.unhealthyUntil) {
        return 0;
      }
      if (entry.unhealthyUntil < earliest) {
        earliest = entry.unhealthyUntil;
      }
    }

    return Number.isFinite(earliest) ? Math.max(0, earliest - now) : 0;
  }

  markHealthy(id) {
    const entry = this.byId.get(id);
    if (!entry) return;
    entry.unhealthyUntil = 0;
    entry.lastSuccessAt = new Date().toISOString();
    entry.successes += 1;
  }

  markUnhealthy(id, reason) {
    const entry = this.byId.get(id);
    if (!entry) return;

    const now = Date.now();
    entry.unhealthyUntil = now + this.cooldownMs;
    entry.lastError = reason;
    entry.lastFailureAt = new Date(now).toISOString();
    entry.failures += 1;

    console.warn(
      `[ProxyPool] Marked ${entry.id} (${entry.label}) unhealthy for ${this.cooldownMs}ms: ${reason}`
    );
  }

  getStatus() {
    const now = Date.now();
    const proxies = this.entries.map((entry) => {
      const healthy = now >= entry.unhealthyUntil;
      return {
        id: entry.id,
        type: entry.type,
        label: entry.label,
        healthy,
        unhealthyUntil: healthy ? null : new Date(entry.unhealthyUntil).toISOString(),
        lastError: entry.lastError,
        lastFailureAt: entry.lastFailureAt,
        lastSuccessAt: entry.lastSuccessAt,
        successes: entry.successes,
        failures: entry.failures,
      };
    });

    const healthyCount = proxies.filter((p) => p.healthy).length;
    return {
      total: proxies.length,
      healthy: healthyCount,
      unhealthy: proxies.length - healthyCount,
      cooldownMs: this.cooldownMs,
      items: proxies,
    };
  }
}
