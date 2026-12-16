import { hasAdMarkers, rewriteMediaPlaylist } from './hlsParser.js';
import {
  createFirefoxSafeWorkerProxy,
  installMainThreadFallbackHooks,
  isFirefoxEnvironment,
} from './firefoxfix.js';

const WORKER_MSG_TYPE = '__TWITCH_ADBLOCK_PROCESS_M3U8__';
const WORKER_RES_TYPE = '__TWITCH_ADBLOCK_M3U8_RESULT__';
const SEGMENT_EXT_REGEX = /\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;

function isUsherMasterUrl(url) {
  return typeof url === 'string' && url.includes('usher.ttvnw.net/api/channel/hls/');
}

function isMediaPlaylistUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (isUsherMasterUrl(url) || SEGMENT_EXT_REGEX.test(url)) return false;

  const isTwitchHost = url.includes('ttvnw.net/') || url.includes('twitch.tv/');
  if (!isTwitchHost) return false;

  return url.includes('/v1/playlist/') || url.includes('.m3u8');
}

function isAdTrackingUrl(url) {
  return typeof url === 'string' && url.includes('edge.ads.twitch.tv');
}

function resolveFetchUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

function buildWorkerBootstrap(originalUrl) {
  return `
    (() => {
      const nativeFetch = self.fetch.bind(self);
      const pending = new Map();
      const segExtRegex = /\\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;
      let seq = 0;

      function isPlaylistUrl(url) {
        if (!url || segExtRegex.test(url)) return false;
        if (!url.includes('ttvnw.net/') && !url.includes('twitch.tv/')) return false;
        return url.includes('usher.ttvnw.net/api/channel/hls/') || url.includes('/v1/playlist/') || url.includes('.m3u8');
      }

      self.addEventListener('message', (event) => {
        const data = event.data;
        if (!data || data.type !== '${WORKER_RES_TYPE}') return;
        event.stopImmediatePropagation();
        const resolver = pending.get(data.id);
        if (resolver) {
          pending.delete(data.id);
          resolver(data);
        }
      }, true);

      function emergencyStripAds(manifest) {
        const markers = [
          'twitch-stitched-ad',
          'stitched-ad',
          'x-tv-twitch-ad',
          'scte35-out',
          'amazon-ad',
          'ext-x-scte35-out',
          'ext-x-twitch-ad',
        ];
        const hasMarker = (str) => {
          const lower = str.toLowerCase();
          return markers.some((m) => lower.includes(m));
        };
        if (typeof manifest !== 'string' || !hasMarker(manifest)) return manifest;

        const lines = manifest.split(/\\r?\\n/);
        const headers = [];
        const segments = [];
        const footers = [];
        let pendingTags = [];
        let mediaSequence = 0;
        let seenFirstSegment = false;
        let inAdRange = false;
        let seenAdInRange = false;

        const nextIsLive = (idx) => {
          for (let j = idx + 1; j < lines.length; j += 1) {
            const nxt = lines[j];
            if (!nxt) continue;
            if (nxt.startsWith('#EXT-X-SCTE35-IN')) return true;
            if (hasMarker(nxt)) return false;
            if (nxt.startsWith('#EXTINF:')) return nxt.toLowerCase().includes(',live');
            if (!nxt.startsWith('#')) return !hasMarker(nxt);
          }
          return false;
        };

        const isSegTag = (l) =>
          l.startsWith('#EXTINF:') ||
          l.startsWith('#EXT-X-PROGRAM-DATE-TIME:') ||
          l.startsWith('#EXT-X-DISCONTINUITY') ||
          l.startsWith('#EXT-X-BYTERANGE:') ||
          l.startsWith('#EXT-X-KEY:') ||
          l.startsWith('#EXT-X-MAP:');

        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (!line) continue;
          if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            const seqNum = Number.parseInt(line.split(':')[1] || '0', 10);
            if (Number.isFinite(seqNum)) mediaSequence = seqNum;
            if (!seenFirstSegment) headers.push(line);
            continue;
          }
          if (line.startsWith('#EXT-X-ENDLIST')) { footers.push(line); continue; }
          if (line.startsWith('#')) {
            if (line.startsWith('#EXT-X-DATERANGE:') && hasMarker(line)) {
              inAdRange = true; seenAdInRange = false; continue;
            }
            if (line.startsWith('#EXT-X-SCTE35-OUT')) {
              inAdRange = true; seenAdInRange = false; continue;
            }
            if (line.startsWith('#EXT-X-SCTE35-IN')) {
              inAdRange = false; seenAdInRange = false; continue;
            }
            if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) continue;
            if (line.startsWith('#EXT-X-DISCONTINUITY') && inAdRange && seenAdInRange && nextIsLive(i)) {
              inAdRange = false; seenAdInRange = false;
            }
            if (!seenFirstSegment && !isSegTag(line)) {
              headers.push(line);
            } else {
              pendingTags.push(line);
            }
            continue;
          }
          seenFirstSegment = true;
          const isAd = inAdRange || pendingTags.some(hasMarker) || hasMarker(line);
          if (isAd && inAdRange) seenAdInRange = true;
          const cleanTags = pendingTags
            .filter((t) => !hasMarker(t) || t.startsWith('#EXTINF:'))
            .map((t) => {
              if (t.startsWith('#EXTINF:') && hasMarker(t)) {
                const idx = t.indexOf(',');
                return idx !== -1 ? t.slice(0, idx + 1) + 'live' : t;
              }
              return t;
            });
          segments.push({ tags: cleanTags, uri: line, isAd });
          pendingTags = [];
        }

        let leadingStripped = 0;
        let seenKept = false;
        let needDisc = false;
        const kept = [];
        for (const seg of segments) {
          if (!seg.isAd) {
            const tags = [...seg.tags];
            if (needDisc && !tags.includes('#EXT-X-DISCONTINUITY')) tags.unshift('#EXT-X-DISCONTINUITY');
            needDisc = false;
            seenKept = true;
            kept.push({ tags, uri: seg.uri });
          } else if (!seenKept) {
            leadingStripped += 1;
          } else {
            needDisc = true;
          }
        }

        if (kept.length === 0 && segments.length > 0) {
          const last = segments[segments.length - 1];
          const tags = [...last.tags];
          if (!tags.includes('#EXT-X-DISCONTINUITY')) tags.unshift('#EXT-X-DISCONTINUITY');
          kept.push({ tags, uri: last.uri });
          leadingStripped = Math.max(0, leadingStripped - 1);
        }

        const outHeaders = headers
          .filter((l) => !hasMarker(l) && !l.startsWith('#EXT-X-TWITCH-PREFETCH:'))
          .map((l) => (l.startsWith('#EXT-X-MEDIA-SEQUENCE:') ? '#EXT-X-MEDIA-SEQUENCE:' + (mediaSequence + leadingStripped) : l));

        const out = [...outHeaders];
        for (const s of kept) out.push(...s.tags, s.uri);
        out.push(...footers);
        return out.join('\\n') + '\\n';
      }

      function processInMainThread(kind, url, text) {
        return new Promise((resolve) => {
          const id = ++seq;
          const timer = setTimeout(() => {
            pending.delete(id);
            const fallbackText =
              kind === 'media' && typeof text === 'string' ? emergencyStripAds(text) : text;
            resolve({ text: fallbackText, timedOut: true });
          }, 5000);

          pending.set(id, (result) => {
            clearTimeout(timer);
            resolve(result);
          });

          self.postMessage({ type: '${WORKER_MSG_TYPE}', id, kind, url, text });
        });
      }

      self.fetch = async function patchedWorkerFetch(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';

        if (url.includes('edge.ads.twitch.tv')) {
          return new Response('', { status: 204 });
        }

        if (url.includes('usher.ttvnw.net/api/channel/hls/')) {
          const proxyResult = await processInMainThread('master-proxy', url, null);
          if (proxyResult && typeof proxyResult.text === 'string') {
            return new Response(proxyResult.text, {
              status: 200,
              headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            });
          }
        }

        const response = await nativeFetch(input, init);
        if (!isPlaylistUrl(url) || !response.ok) {
          return response;
        }

        const originalText = await response.text();
        const kind = url.includes('usher.ttvnw.net/api/channel/hls/') ? 'master' : 'media';
        const processed = await processInMainThread(kind, url, originalText);

        return new Response(processed?.text ?? originalText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      };

      importScripts(${JSON.stringify(originalUrl)});
    })();
  `;
}

function installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger }) {
  const XHR = pageWindow.XMLHttpRequest;
  if (typeof XHR !== 'function') return;

  const nativeOpen = XHR.prototype.open;
  const nativeSend = XHR.prototype.send;
  const nativeAbort = XHR.prototype.abort;

  XHR.prototype.open = function hookedOpen(method, url, ...rest) {
    this._taMethod = typeof method === 'string' ? method.toUpperCase() : 'GET';
    this._taUrl = url instanceof URL ? url.href : String(url ?? '');
    this._taAborted = false;
    return nativeOpen.call(this, method, url, ...rest);
  };

  XHR.prototype.abort = function hookedAbort() {
    this._taAborted = true;
    if (this._taAbortController) {
      this._taAbortController.abort();
      this._taAbortController = null;
    }
    return nativeAbort.call(this);
  };

  XHR.prototype.send = function hookedSend(body) {
    const cfg = configStore.get();
    const url = this._taUrl ?? '';

    if (!cfg.enabled) {
      return nativeSend.call(this, body);
    }

    if (cfg.strictMode && isAdTrackingUrl(url)) {
      logger.debug('Hooks', `Blocked XHR ad tracking request: ${url}`);
      completeSyntheticXhr(this, { status: 204, statusText: 'No Content', text: '' });
      return undefined;
    }

    const isMaster = isUsherMasterUrl(url);
    const isMedia = !isMaster && isMediaPlaylistUrl(url);
    const isTextResponse = !this.responseType || this.responseType === 'text';

    if ((!isMaster && !isMedia) || !isTextResponse) {
      return nativeSend.call(this, body);
    }

    this._taAborted = false;
    const controller = new AbortController();
    this._taAbortController = controller;

    (async () => {
      try {
        if (isMaster) {
          const proxyManifest = await engine.tryFetchMasterViaProxy(url);
          if (this._taAborted) return;
          if (proxyManifest !== null) {
            completeSyntheticXhr(this, {
              status: 200,
              statusText: 'OK',
              text: proxyManifest,
              responseURL: url,
            });
            return;
          }
        }

        const res = await nativeFetch(url, {
          method: this._taMethod || 'GET',
          signal: controller.signal,
        });
        const rawText = await res.text();
        if (this._taAborted) return;

        const finalText = res.ok
          ? isMaster
            ? engine.processMasterPlaylist(url, rawText)
            : await engine.processMediaPlaylist(url, rawText)
          : rawText;

        if (this._taAborted) return;

        completeSyntheticXhr(this, {
          status: res.status,
          statusText: res.statusText || 'OK',
          text: finalText,
          responseURL: res.url || url,
        });
      } catch (err) {
        if (this._taAborted || err?.name === 'AbortError') return;
        logger.debug('Hooks', `XHR playlist hook error, falling back: ${err?.message}`);
        nativeSend.call(this, body);
      } finally {
        this._taAbortController = null;
      }
    })();

    return undefined;
  };
}

function completeSyntheticXhr(xhr, { status, statusText, text, responseURL = '' }) {
  // Start at OPENED (1) and step cleanly through HEADERS_RECEIVED (2), LOADING (3), DONE (4).
  let currentState = 1;
  const contentType = text.trimStart().startsWith('#EXTM3U')
    ? 'application/vnd.apple.mpegurl'
    : 'text/plain';

  Object.defineProperties(xhr, {
    readyState: { configurable: true, get: () => currentState },
    status: { configurable: true, get: () => (currentState >= 2 ? status : 0) },
    statusText: { configurable: true, get: () => (currentState >= 2 ? statusText : '') },
    responseText: { configurable: true, get: () => (currentState >= 3 ? text : '') },
    response: { configurable: true, get: () => (currentState >= 3 ? text : '') },
    responseURL: { configurable: true, get: () => responseURL },
    getResponseHeader: {
      configurable: true,
      value: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null),
    },
    getAllResponseHeaders: {
      configurable: true,
      value: () => `content-type: ${contentType}\r\n`,
    },
  });

  queueMicrotask(() => {
    for (const nextState of [2, 3, 4]) {
      if (xhr._taAborted) return;
      currentState = nextState;
      xhr.dispatchEvent(new Event('readystatechange'));
    }

    if (xhr._taAborted) return;
    const progressInit = {
      lengthComputable: true,
      loaded: text.length,
      total: text.length,
    };
    xhr.dispatchEvent(new ProgressEvent('load', progressInit));
    xhr.dispatchEvent(new ProgressEvent('loadend', progressInit));
  });
}

function attachWorkerMessageBridge(worker, { configStore, engine, logger }) {
  // Intercept internal bridge messages before Twitch's message listeners see them.
  worker.addEventListener('message', async (event) => {
    const data = event.data;
    if (!data || data.type !== WORKER_MSG_TYPE) return;

    event.stopImmediatePropagation();

    let resultText = data.text;
    try {
      if (data.kind === 'master-proxy') {
        resultText = await engine.tryFetchMasterViaProxy(data.url);
      } else if (data.kind === 'master') {
        resultText = engine.processMasterPlaylist(data.url, data.text);
      } else if (data.kind === 'media') {
        resultText = await engine.processMediaPlaylist(data.url, data.text);
      }
    } catch (err) {
      logger.warn('Hooks', `Worker playlist processing error: ${err.message}`);
      const cfg = configStore.get();
      if (cfg.enabled && data.kind === 'media' && hasAdMarkers(data.text)) {
        resultText = rewriteMediaPlaylist(data.text, { strictMode: cfg.strictMode }).manifest;
      }
    }

    try {
      worker.postMessage({
        type: WORKER_RES_TYPE,
        id: data.id,
        text: resultText,
      });
    } catch {
      // Ignore if the worker was terminated while processing.
    }
  });
}

/**
 * Installs document-start hooks on pageWindow.fetch, XMLHttpRequest, and Worker.
 */
export function installHooks({ pageWindow, configStore, engine, logger }) {
  const nativeFetch = pageWindow.fetch.bind(pageWindow);
  const NativeWorker = pageWindow.Worker;
  const firefoxMode = isFirefoxEnvironment();

  const hookedFetch = async function hookedFetch(input, init) {
    const cfg = configStore.get();
    if (!cfg.enabled) {
      return nativeFetch(input, init);
    }

    const url = resolveFetchUrl(input);

    if (cfg.strictMode && isAdTrackingUrl(url)) {
      logger.debug('Hooks', `Blocked ad tracking request: ${url}`);
      return new Response('', { status: 204 });
    }

    if (isUsherMasterUrl(url)) {
      const proxyManifest = await engine.tryFetchMasterViaProxy(url);
      if (proxyManifest !== null) {
        return new Response(proxyManifest, {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        });
      }

      const response = await nativeFetch(input, init);
      if (!response.ok) return response;

      const text = await response.text();
      const processed = engine.processMasterPlaylist(url, text);
      return new Response(processed, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    if (isMediaPlaylistUrl(url)) {
      const response = await nativeFetch(input, init);
      if (!response.ok) return response;

      const text = await response.text();
      const processed = await engine.processMediaPlaylist(url, text);
      return new Response(processed, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    return nativeFetch(input, init);
  };

  if (firefoxMode) {
    installMainThreadFallbackHooks({
      pageWindow,
      hookedFetch,
      installXhr: () => installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger }),
      logger,
    });
  } else {
    pageWindow.fetch = hookedFetch;
    installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger });
  }

  if (typeof NativeWorker === 'function') {
    if (firefoxMode) {
      createFirefoxSafeWorkerProxy(
        NativeWorker,
        (urlString) => {
          const absoluteUrl = new URL(urlString, pageWindow.location.href).href;
          return {
            bootstrapCode: buildWorkerBootstrap(absoluteUrl),
            onWorkerCreated: (worker) =>
              attachWorkerMessageBridge(worker, { configStore, engine, logger }),
          };
        },
        logger
      );
    } else {
      pageWindow.Worker = function HookedWorker(scriptURL, options) {
        const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);

        // Module workers cannot use importScripts(); pass them through unmodified.
        if (options?.type === 'module') {
          return new NativeWorker(scriptURL, options);
        }

        let worker;
        try {
          const absoluteUrl = new URL(urlString, pageWindow.location.href).href;
          const blob = new Blob([buildWorkerBootstrap(absoluteUrl)], {
            type: 'application/javascript',
          });
          const wrapperUrl = URL.createObjectURL(blob);
          worker = new NativeWorker(wrapperUrl, options);
          URL.revokeObjectURL(wrapperUrl);
        } catch (err) {
          logger.warn('Hooks', `Worker wrap failed, falling back to native Worker: ${err.message}`);
          return new NativeWorker(scriptURL, options);
        }

        attachWorkerMessageBridge(worker, { configStore, engine, logger });

        return worker;
      };

      pageWindow.Worker.prototype = NativeWorker.prototype;
    }
  }

  logger.info('Hooks', 'Installed fetch, XHR, and Worker hooks');
}
