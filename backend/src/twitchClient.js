import https from 'node:https';

const PLAYBACK_ACCESS_TOKEN_QUERY = `
query PlaybackAccessToken($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(
    channelName: $login,
    params: { platform: "web", playerBackend: "mediaplayer", playerType: $playerType }
  ) @include(if: $isLive) {
    value
    signature
    __typename
  }
}
`.trim();

// Markers checked on the master playlist. Note: Twitch frequently injects mid-roll
// ad markers only into variant (quality-level) .m3u8 playlists, so client-side
// variant/segment filtering in the userscript remains necessary for mid-rolls.
const AD_MARKERS = [
  'twitch-stitched-ad',
  'stitched-ad',
  'x-tv-twitch-ad',
  'scte35-out',
  'amazon-ad',
];

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export class ChannelOfflineError extends Error {
  constructor(channel) {
    super(`Channel "${channel}" is offline or does not exist.`);
    this.name = 'ChannelOfflineError';
    this.statusCode = 404;
  }
}

export class AllProxiesUnhealthyError extends Error {
  constructor(retryAfterMs = 0) {
    super('All configured upstream proxies are currently unhealthy or in cooldown.');
    this.name = 'AllProxiesUnhealthyError';
    this.statusCode = 503;
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  }
}

class ProxyFailureError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProxyFailureError';
  }
}

function detectAdMarker(manifest) {
  const lower = manifest.toLowerCase();
  for (const marker of AD_MARKERS) {
    if (lower.includes(marker)) {
      return marker;
    }
  }
  return null;
}

function performHttpsRequest(
  targetUrl,
  { method = 'GET', headers = {}, body = null, agent, timeoutMs, maxBytes = DEFAULT_MAX_RESPONSE_BYTES }
) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl);
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const declaredLength = Number.parseInt(res.headers['content-length'] ?? '', 10);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          const err = new ProxyFailureError(`Upstream response exceeds ${maxBytes} byte limit`);
          res.destroy();
          req.destroy(err);
          fail(err);
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            const err = new ProxyFailureError(`Upstream response exceeded ${maxBytes} byte limit`);
            res.destroy();
            req.destroy(err);
            fail(err);
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks, totalBytes).toString('utf8'),
          });
        });

        res.on('error', (err) => {
          fail(new ProxyFailureError(`Response stream error: ${err.message}`));
        });
      }
    );

    req.on('timeout', () => {
      const err = new ProxyFailureError(`Request timed out after ${timeoutMs}ms`);
      req.destroy(err);
      fail(err);
    });

    req.on('error', (err) => {
      if (err instanceof ProxyFailureError) {
        fail(err);
      } else {
        fail(new ProxyFailureError(`Network error: ${err.message}`));
      }
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Fetches Twitch PlaybackAccessToken and Usher master .m3u8 manifests
 * with proxy rotation and ad-marker detection.
 */
export class TwitchClient {
  /**
   * @param {object} options
   * @param {import('./proxyPool.js').ProxyPool} options.proxyPool
   * @param {string} options.clientId
   * @param {string} options.playerType
   * @param {number} options.timeoutMs
   * @param {number} [options.maxResponseBytes]
   */
  constructor({
    proxyPool,
    clientId,
    playerType = 'site',
    timeoutMs = 5000,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  }) {
    this.proxyPool = proxyPool;
    this.clientId = clientId;
    this.playerType = playerType;
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
  }

  /**
   * Fetches a clean (ad-free) master playlist for a live channel.
   * Rotates immediately to the next healthy proxy on 403/429/timeout or ad detection.
   * @param {string} channel
   * @param {string} supportedCodecs
   * @returns {Promise<{ manifest: string, proxyId: string }>}
   */
  async fetchCleanManifest(channel, supportedCodecs) {
    const attemptedIds = new Set();
    let lastError = null;

    while (attemptedIds.size < this.proxyPool.size) {
      const proxy = this.proxyPool.getNextHealthy(attemptedIds);
      if (!proxy) {
        if (attemptedIds.size === 0) {
          throw new AllProxiesUnhealthyError(this.proxyPool.getEarliestRecoveryMs());
        }
        break;
      }

      attemptedIds.add(proxy.id);

      try {
        // Both GQL token and Usher playlist must use the same proxy so IP/region binding matches.
        const { value: token, signature } = await this.#fetchAccessToken(channel, proxy);
        const manifest = await this.#fetchUsherPlaylist(channel, token, signature, supportedCodecs, proxy);

        const adMarker = detectAdMarker(manifest);
        if (adMarker) {
          throw new ProxyFailureError(`Ad marker detected (${adMarker})`);
        }

        this.proxyPool.markHealthy(proxy.id);
        return { manifest, proxyId: proxy.id };
      } catch (err) {
        if (err instanceof ChannelOfflineError) {
          throw err;
        }

        lastError = err;
        this.proxyPool.markUnhealthy(proxy.id, err.message);
      }
    }

    throw lastError ?? new AllProxiesUnhealthyError(this.proxyPool.getEarliestRecoveryMs());
  }

  async #fetchAccessToken(channel, proxy) {
    const payload = JSON.stringify({
      operationName: 'PlaybackAccessToken',
      variables: {
        isLive: true,
        login: channel,
        isVod: false,
        vodID: '',
        playerType: this.playerType,
      },
      query: PLAYBACK_ACCESS_TOKEN_QUERY,
    });

    const response = await performHttpsRequest('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: {
        'Client-ID': this.clientId,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': USER_AGENT,
        'Content-Length': Buffer.byteLength(payload),
      },
      body: payload,
      agent: proxy.agent,
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxResponseBytes,
    });

    if (response.statusCode === 403 || response.statusCode === 429 || response.statusCode >= 500) {
      throw new ProxyFailureError(`GQL HTTP ${response.statusCode}`);
    }

    if (response.statusCode !== 200) {
      throw new ProxyFailureError(`Unexpected GQL HTTP ${response.statusCode}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new ProxyFailureError('Invalid JSON response from Twitch GQL');
    }

    const tokenData = parsed?.data?.streamPlaybackAccessToken;
    if (!tokenData?.value || !tokenData?.signature) {
      throw new ChannelOfflineError(channel);
    }

    return tokenData;
  }

  async #fetchUsherPlaylist(channel, token, signature, supportedCodecs, proxy) {
    const params = new URLSearchParams({
      allow_source: 'true',
      allow_audio_only: 'true',
      allow_spectre: 'false',
      fast_bread: 'true',
      p: String(Math.floor(Math.random() * 9_999_999)),
      player_backend: 'mediaplayer',
      playlist_include_framerate: 'true',
      reassignments_supported: 'true',
      sig: signature,
      token,
      cdm: 'wv',
      type: 'any',
    });

    if (supportedCodecs) {
      params.set('supported_codecs', supportedCodecs);
    }

    const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${params.toString()}`;

    const response = await performHttpsRequest(usherUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/vnd.apple.mpegurl, application/x-mpegURL, */*',
        'User-Agent': USER_AGENT,
      },
      agent: proxy.agent,
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxResponseBytes,
    });

    if (response.statusCode === 404) {
      throw new ChannelOfflineError(channel);
    }

    if (response.statusCode === 403 || response.statusCode === 429 || response.statusCode >= 500) {
      throw new ProxyFailureError(`Usher HTTP ${response.statusCode}`);
    }

    if (response.statusCode !== 200) {
      throw new ProxyFailureError(`Unexpected Usher HTTP ${response.statusCode}`);
    }

    if (!response.text.trimStart().startsWith('#EXTM3U')) {
      throw new ProxyFailureError('Upstream Usher response is not a valid #EXTM3U manifest');
    }

    return response.text;
  }
}
