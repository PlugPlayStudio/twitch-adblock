import { extractChannelFromUrl, hasAdMarkers, rewriteMediaPlaylist } from './hlsParser.js';
import {
  WORKER_READY_TYPE,
  createBlobSourceTracker,
  createFirefoxSafeWorkerProxy,
  createManagedBlobUrl,
  detectEnvironment,
  createWorkerRuntimeCircuit,
  getWorkerRuntimeScope,
  installMainThreadFallbackHooks,
  isFatalMediaWorkerError,
} from './firefoxfix.js';

const WORKER_MSG_TYPE = '__TWITCH_ADBLOCK_PROCESS_M3U8__';
const WORKER_RES_TYPE = '__TWITCH_ADBLOCK_M3U8_RESULT__';
const WORKER_CANCEL_TYPE = '__TWITCH_ADBLOCK_CANCEL_M3U8__';
const SEGMENT_EXT_REGEX = /\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;

const USHER_MASTER_REGEX = /usher\.ttvnw\.net\/api\/(?:v\d+\/)?channel\/hls\//i;

function isUsherMasterUrl(url) {
  return typeof url === 'string' && USHER_MASTER_REGEX.test(url);
}

function isMediaPlaylistUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (isUsherMasterUrl(url) || SEGMENT_EXT_REGEX.test(url)) return false;

  const lower = url.toLowerCase();
  const isTwitchHost = lower.includes('ttvnw.net/') || lower.includes('twitch.tv/');
  if (!isTwitchHost) return false;

  return lower.includes('/v1/playlist/') || lower.includes('.m3u8');
}

function isAdTrackingUrl(url) {
  return typeof url === 'string' && url.toLowerCase().includes('edge.ads.twitch.tv');
}

function resolveFetchUrl(input, baseHref) {
  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else if (input && typeof input === 'object') {
    if (typeof input.url === 'string') raw = input.url;
    else if (typeof input.href === 'string') raw = input.href;
  }
  if (!raw) return '';
  if (baseHref) {
    try {
      return new URL(raw, baseHref).href;
    } catch {
      return raw;
    }
  }
  return raw;
}

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function getRequestMethod(input, init) {
  const raw = init?.method ?? (input && typeof input === 'object' ? input.method : undefined) ?? 'GET';
  return String(raw).toUpperCase();
}

function resolveEffectiveSignal(input, init) {
  if (init != null && init.signal !== undefined) {
    return init.signal;
  }
  return input && typeof input === 'object' ? input.signal : undefined;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason !== undefined ? signal.reason : createAbortError();
  }
}

function formatSafeTrackingTarget(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return 'tracking-endpoint';
  }
}

export function buildWorkerBootstrap(originalUrl, inlineSource = null) {
  return `
    (() => {
      const nativeFetch = self.fetch.bind(self);
      const pending = new Map();
      const segExtRegex = /\\.(?:ts|m4s|mp4|aac|key)(?:$|[?#])/i;
      let seq = 0;

      const usherMasterRegex = /usher\\.ttvnw\\.net\\/api\\/(?:v\\d+\\/)?channel\\/hls\\//i;

      function resolveWorkerUrl(input) {
        let raw = '';
        if (typeof input === 'string') {
          raw = input;
        } else if (input && typeof input === 'object') {
          if (typeof input.url === 'string') raw = input.url;
          else if (typeof input.href === 'string') raw = input.href;
        }
        if (!raw) return '';
        try {
          return new URL(raw, self.location && self.location.href ? self.location.href : undefined).href;
        } catch {
          return raw;
        }
      }

      function isMasterUrl(url) {
        return typeof url === 'string' && usherMasterRegex.test(url);
      }

      function isPlaylistUrl(url) {
        if (!url || segExtRegex.test(url)) return false;
        const lower = url.toLowerCase();
        if (!lower.includes('ttvnw.net/') && !lower.includes('twitch.tv/')) return false;
        return isMasterUrl(url) || lower.includes('/v1/playlist/') || lower.includes('.m3u8');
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

      const BRIDGE_TIMEOUTS = {
        'master-proxy': 8000,
        media: 6000,
        master: 3000,
      };

      function createWorkerAbortError(reason) {
        if (reason !== undefined) return reason;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        return err;
      }

      function processInMainThread(kind, url, text, signal) {
        if (signal && signal.aborted) {
          return Promise.reject(createWorkerAbortError(signal.reason));
        }

        return new Promise((resolve, reject) => {
          const id = ++seq;
          const timeoutMs = BRIDGE_TIMEOUTS[kind] || 5000;
          let settled = false;

          const cleanup = () => {
            clearTimeout(timer);
            if (signal && typeof signal.removeEventListener === 'function') {
              signal.removeEventListener('abort', onAbort);
            }
          };

          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            pending.delete(id);
            try {
              self.postMessage({ type: '${WORKER_CANCEL_TYPE}', id });
            } catch {
              // Ignore postMessage failure on terminated worker
            }
            reject(createWorkerAbortError(signal && signal.reason));
          };

          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            pending.delete(id);
            try {
              self.postMessage({ type: '${WORKER_CANCEL_TYPE}', id });
            } catch {
              // Ignore postMessage failure
            }
            resolve({ text, timedOut: true });
          }, timeoutMs);

          if (signal && typeof signal.addEventListener === 'function') {
            signal.addEventListener('abort', onAbort, { once: true });
          }

          pending.set(id, (result) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
          });

          try {
            self.postMessage({ type: '${WORKER_MSG_TYPE}', id, kind, url, text });
          } catch {
            if (settled) return;
            settled = true;
            cleanup();
            pending.delete(id);
            resolve({ text, postError: true });
          }
        });
      }

      function sanitizeRewrittenHeaders(headers) {
        const out = new Headers(headers || undefined);
        out.delete('content-length');
        out.delete('content-encoding');
        out.delete('transfer-encoding');
        if (!out.has('content-type')) {
          out.set('content-type', 'application/vnd.apple.mpegurl');
        }
        return out;
      }

      self.fetch = async function patchedWorkerFetch(input, init) {
        const effectiveSignal =
          init != null && init.signal !== undefined
            ? init.signal
            : (input && typeof input === 'object' ? input.signal : undefined);
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }
        const url = resolveWorkerUrl(input);
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();

        if (url.toLowerCase().includes('edge.ads.twitch.tv')) {
          return new Response(null, { status: 204 });
        }

        let attemptedMasterProxy = false;
        if (method === 'GET' && isMasterUrl(url)) {
          attemptedMasterProxy = true;
          const proxyResult = await processInMainThread('master-proxy', url, null, effectiveSignal);
          if (effectiveSignal && effectiveSignal.aborted) {
            throw createWorkerAbortError(effectiveSignal.reason);
          }
          if (proxyResult && typeof proxyResult.text === 'string') {
            return new Response(proxyResult.text, {
              status: 200,
              headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            });
          }
        }

        const response = await nativeFetch(input, init);
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }
        const effectiveUrl = (response && response.url) ? resolveWorkerUrl(response.url) : url;
        if (method !== 'GET' || (!isPlaylistUrl(url) && !isPlaylistUrl(effectiveUrl)) || !response.ok) {
          return response;
        }

        const originalText = await response.text();
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }
        const effectiveIsMaster = isMasterUrl(effectiveUrl);
        if (!attemptedMasterProxy && effectiveIsMaster) {
          const proxyResult = await processInMainThread('master-proxy', effectiveUrl, null, effectiveSignal);
          if (effectiveSignal && effectiveSignal.aborted) {
            throw createWorkerAbortError(effectiveSignal.reason);
          }
          if (proxyResult && typeof proxyResult.text === 'string') {
            return new Response(proxyResult.text, {
              status: 200,
              headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            });
          }
        }
        const kind = (effectiveIsMaster || isMasterUrl(url)) ? 'master' : 'media';
        const processed = await processInMainThread(kind, effectiveUrl || url, originalText, effectiveSignal);
        if (effectiveSignal && effectiveSignal.aborted) {
          throw createWorkerAbortError(effectiveSignal.reason);
        }

        const outText = typeof processed?.text === 'string' ? processed.text : originalText;
        if (outText === originalText) {
          return new Response(originalText, {
            status: response.status,
            statusText: response.statusText,
            headers: sanitizeRewrittenHeaders(response.headers),
          });
        }
        return new Response(outText, {
          status: response.status,
          statusText: response.statusText,
          headers: sanitizeRewrittenHeaders(response.headers),
        });
      };

      ${
        typeof inlineSource === 'string'
          ? `})();\n${inlineSource}\n;self.postMessage({ type: '${WORKER_READY_TYPE}' });`
          : `importScripts(${JSON.stringify(originalUrl)});\n      self.postMessage({ type: '${WORKER_READY_TYPE}' });\n    })();`
      }
  `;
}

const SYNTHETIC_XHR_PROPS = [
  'readyState',
  'status',
  'statusText',
  'responseText',
  'response',
  'responseURL',
  'getResponseHeader',
  'getAllResponseHeaders',
];

const FORBIDDEN_OR_STALE_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'set-cookie',
  'set-cookie2',
]);

const xhrStateMap = new WeakMap();

function getXhrState(xhr) {
  let state = xhrStateMap.get(xhr);
  if (!state) {
    state = {
      generation: 0,
      method: 'GET',
      url: '',
      async: true,
      hasCredentialsInOpen: false,
      requestHeaders: [],
      activeCtx: null,
    };
    xhrStateMap.set(xhr, state);
  }
  return state;
}

function isXhrCtxValid(xhr, ctx) {
  const state = xhrStateMap.get(xhr);
  return Boolean(
    state &&
      state.generation === ctx.generation &&
      state.activeCtx === ctx &&
      !ctx.aborted &&
      !ctx.timedOut &&
      !ctx.finalized
  );
}

function invalidateXhrCtx(state) {
  const prev = state.activeCtx;
  if (!prev) return;
  state.activeCtx = null;
  prev.aborted = true;
  if (prev.timeoutId) {
    clearTimeout(prev.timeoutId);
    prev.timeoutId = null;
  }
  try {
    prev.controller.abort();
  } catch {
    // Ignore abort errors
  }
}

function resetSyntheticXhrProps(xhr) {
  for (const prop of SYNTHETIC_XHR_PROPS) {
    if (Object.prototype.hasOwnProperty.call(xhr, prop)) {
      try {
        delete xhr[prop];
      } catch {
        // Ignore non-configurable own properties
      }
    }
  }
}

function resolveXhrUrl(rawUrl, pageWindow) {
  const str = rawUrl instanceof URL ? rawUrl.href : String(rawUrl ?? '');
  try {
    return new URL(str, pageWindow?.location?.href || undefined).href;
  } catch {
    return str;
  }
}

function installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger }) {
  const XHR = pageWindow.XMLHttpRequest;
  if (typeof XHR !== 'function') return;

  const nativeOpen = XHR.prototype.open;
  const nativeSend = XHR.prototype.send;
  const nativeAbort = XHR.prototype.abort;
  const nativeSetRequestHeader = XHR.prototype.setRequestHeader;

  const hookedOpen = function hookedOpen(method, url, async = true, user, password) {
    const state = getXhrState(this);
    state.generation += 1;
    invalidateXhrCtx(state);
    resetSyntheticXhrProps(this);

    state.method = typeof method === 'string' ? method.toUpperCase() : 'GET';
    state.url = resolveXhrUrl(url, pageWindow);
    state.async = async !== false;
    state.hasCredentialsInOpen = user != null || password != null;
    state.requestHeaders = [];

    return nativeOpen.call(this, method, url, async, user, password);
  };

  const hookedSetRequestHeader = typeof nativeSetRequestHeader === 'function'
    ? function hookedSetRequestHeader(name, value) {
        const state = getXhrState(this);
        if (typeof name === 'string') state.requestHeaders.push([name, String(value)]);
        return nativeSetRequestHeader.call(this, name, value);
      }
    : null;

  const hookedAbort = function hookedAbort() {
    const state = getXhrState(this);
    invalidateXhrCtx(state);
    return nativeAbort.call(this);
  };

  const hookedSend = function hookedSend(body) {
    const cfg = configStore.get();
    const state = getXhrState(this);
    const url = state.url;

    const isSupportedMethod = state.method === 'GET' || state.method === 'HEAD';
    const isTextResponse = !this.responseType || this.responseType === 'text';

    if (
      !cfg.enabled ||
      !state.async ||
      state.hasCredentialsInOpen ||
      !isSupportedMethod ||
      body != null ||
      !isTextResponse
    ) {
      return nativeSend.call(this, body);
    }

    if (cfg.strictMode && isAdTrackingUrl(url)) {
      engine.recordPlayerRequestIntercepted?.();
      logger.debug('Hooks', `Blocked XHR ad tracking request: ${formatSafeTrackingTarget(url)} (reason=ad-tracking-domain)`);
      const ctx = {
        generation: state.generation,
        controller: new AbortController(),
        timeoutId: null,
        aborted: false,
        timedOut: false,
        finalized: false,
      };
      state.activeCtx = ctx;
      completeSyntheticXhr(this, ctx, { status: 204, statusText: 'No Content', text: '' });
      return undefined;
    }

    const isMaster = isUsherMasterUrl(url);
    const isMedia = !isMaster && isMediaPlaylistUrl(url);

    if (!isMaster && !isMedia) {
      return nativeSend.call(this, body);
    }

    engine.recordPlayerRequestIntercepted?.();
    if (isMaster) {
      engine.recordHookEvent?.('masterXhr');
    } else {
      engine.recordHookEvent?.('mediaXhr');
    }
    const ctx = {
      generation: state.generation,
      controller: new AbortController(),
      requestEpoch: engine.channelEpoch,
      timeoutId: null,
      aborted: false,
      timedOut: false,
      finalized: false,
    };
    state.activeCtx = ctx;

    if (typeof this.timeout === 'number' && this.timeout > 0) {
      ctx.timeoutId = setTimeout(() => {
        if (!isXhrCtxValid(this, ctx)) return;
        ctx.timedOut = true;
        ctx.timeoutId = null;
        try {
          ctx.controller.abort();
        } catch {
          // Ignore abort errors
        }
        completeSyntheticXhrTerminal(this, ctx, 'timeout');
      }, this.timeout);
    }

    const headersInit = state.requestHeaders.length > 0 ? state.requestHeaders : undefined;
    const credentials = this.withCredentials ? 'include' : 'same-origin';

    (async () => {
      try {
        if (isMaster && state.method === 'GET') {
          const cleanMaster = await (
            engine.tryAcquireCleanMaster?.(url, { signal: ctx.controller.signal }) ??
            engine.tryFetchMasterViaProxy(url, { signal: ctx.controller.signal })
          );
          if (!isXhrCtxValid(this, ctx)) return;
          if (cleanMaster !== null) {
            completeSyntheticXhr(this, ctx, {
              status: 200,
              statusText: 'OK',
              text: cleanMaster,
              responseURL: url,
            });
            return;
          }
        }

        const res = await nativeFetch(url, {
          method: state.method,
          headers: headersInit,
          credentials,
          signal: ctx.controller.signal,
        });
        if (!isXhrCtxValid(this, ctx)) return;

        const isNullBody =
          state.method === 'HEAD' || res.status === 204 || res.status === 205 || res.status === 304;
        const rawText = isNullBody ? '' : await res.text();
        if (!isXhrCtxValid(this, ctx)) return;

        const effectiveUrl = res.url ? resolveXhrUrl(res.url, pageWindow) : url;
        const effectiveIsMaster = isMaster || isUsherMasterUrl(effectiveUrl);
        if (!effectiveIsMaster && ctx.requestEpoch !== engine.channelEpoch) {
          completeSyntheticXhr(this, ctx, {
            status: res.status,
            statusText: res.statusText || 'OK',
            text: rawText,
            responseURL: res.url || url,
            headers: res.headers,
          });
          return;
        }
        if (!isMaster && effectiveIsMaster) {
          engine.recordHookEvent?.('redirectedMaster');
          if (res.ok && state.method === 'GET') {
            const cleanMaster = await (
              engine.tryAcquireCleanMaster?.(effectiveUrl, { signal: ctx.controller.signal }) ??
              engine.tryFetchMasterViaProxy(effectiveUrl, { signal: ctx.controller.signal })
            );
            if (!isXhrCtxValid(this, ctx)) return;
            if (cleanMaster !== null) {
              completeSyntheticXhr(this, ctx, {
                status: 200,
                statusText: 'OK',
                text: cleanMaster,
                responseURL: effectiveUrl,
              });
              return;
            }
          }
        }

        const finalText =
          res.ok && rawText && state.method === 'GET'
            ? effectiveIsMaster
              ? engine.processMasterPlaylist(effectiveUrl, rawText, { signal: ctx.controller.signal })
              : await engine.processMediaPlaylist(effectiveUrl, rawText, {
                  signal: ctx.controller.signal,
                })
            : rawText;

        if (!isXhrCtxValid(this, ctx)) return;
        completeSyntheticXhr(this, ctx, {
          status: res.status,
          statusText: res.statusText || 'OK',
          text: finalText,
          responseURL: res.url || url,
          headers: res.headers,
        });
      } catch (err) {
        if (!isXhrCtxValid(this, ctx) || err?.name === 'AbortError') return;
        logger.debug('Hooks', `XHR playlist hook error: ${err?.message}`);
        completeSyntheticXhrTerminal(this, ctx, 'error');
      } finally {
        if (ctx.timeoutId) {
          clearTimeout(ctx.timeoutId);
          ctx.timeoutId = null;
        }
        if (state.activeCtx === ctx && (ctx.aborted || ctx.timedOut || ctx.finalized)) {
          state.activeCtx = null;
        }
      }
    })();

    return undefined;
  };

  try {
    XHR.prototype.open = hookedOpen;
    if (hookedSetRequestHeader) XHR.prototype.setRequestHeader = hookedSetRequestHeader;
    XHR.prototype.abort = hookedAbort;
    XHR.prototype.send = hookedSend;
  } catch (error) {
    if (XHR.prototype.open === hookedOpen) XHR.prototype.open = nativeOpen;
    if (XHR.prototype.send === hookedSend) XHR.prototype.send = nativeSend;
    if (XHR.prototype.abort === hookedAbort) XHR.prototype.abort = nativeAbort;
    if (hookedSetRequestHeader && XHR.prototype.setRequestHeader === hookedSetRequestHeader) {
      XHR.prototype.setRequestHeader = nativeSetRequestHeader;
    }
    throw error;
  }

  const installed = {
    open: hookedOpen,
    send: hookedSend,
    abort: hookedAbort,
    setRequestHeader: hookedSetRequestHeader,
  };
  return () => {
    if (XHR.prototype.open === installed.open) XHR.prototype.open = nativeOpen;
    if (XHR.prototype.send === installed.send) XHR.prototype.send = nativeSend;
    if (XHR.prototype.abort === installed.abort) XHR.prototype.abort = nativeAbort;
    if (typeof nativeSetRequestHeader === 'function' && XHR.prototype.setRequestHeader === installed.setRequestHeader) {
      XHR.prototype.setRequestHeader = nativeSetRequestHeader;
    }
  };
}

function createXhrProgressEvent(type, loaded = 0, total = 0) {
  if (typeof ProgressEvent === 'function') {
    return new ProgressEvent(type, { lengthComputable: total > 0, loaded, total });
  }
  return new Event(type);
}

function completeSyntheticXhrTerminal(xhr, ctx, eventName) {
  const state = xhrStateMap.get(xhr);
  if (!state || state.generation !== ctx.generation || ctx.aborted || ctx.finalized) return;
  ctx.finalized = true;
  if (ctx.timeoutId) {
    clearTimeout(ctx.timeoutId);
    ctx.timeoutId = null;
  }
  if (state.activeCtx === ctx) {
    state.activeCtx = null;
  }

  let currentState = 4;
  Object.defineProperties(xhr, {
    readyState: { configurable: true, get: () => currentState },
    status: { configurable: true, get: () => 0 },
    statusText: { configurable: true, get: () => '' },
    responseText: { configurable: true, get: () => '' },
    response: { configurable: true, get: () => '' },
  });
  queueMicrotask(() => {
    const currentStateObj = xhrStateMap.get(xhr);
    if (!currentStateObj || currentStateObj.generation !== ctx.generation || ctx.aborted) return;
    xhr.dispatchEvent(new Event('readystatechange'));
    const checkAfter = xhrStateMap.get(xhr);
    if (!checkAfter || checkAfter.generation !== ctx.generation || ctx.aborted) return;
    xhr.dispatchEvent(createXhrProgressEvent(eventName, 0, 0));
    const checkEnd = xhrStateMap.get(xhr);
    if (!checkEnd || checkEnd.generation !== ctx.generation || ctx.aborted) return;
    xhr.dispatchEvent(createXhrProgressEvent('loadend', 0, 0));
  });
}

function completeSyntheticXhr(xhr, ctx, { status, statusText, text, responseURL = '', headers = null, onAvailable = null }) {
  if (!isXhrCtxValid(xhr, ctx)) return;
  ctx.finalized = true;
  if (ctx.timeoutId) {
    clearTimeout(ctx.timeoutId);
    ctx.timeoutId = null;
  }
  const state = xhrStateMap.get(xhr);
  if (state && state.activeCtx === ctx) {
    state.activeCtx = null;
  }

  // Start at OPENED (1) and step cleanly through HEADERS_RECEIVED (2), LOADING (3), DONE (4).
  let currentState = 1;
  const contentType = text.trimStart().startsWith('#EXTM3U')
    ? 'application/vnd.apple.mpegurl'
    : 'text/plain';

  const headerMap = new Map();
  if (headers && typeof headers.forEach === 'function') {
    headers.forEach((value, key) => {
      const lower = String(key).toLowerCase();
      if (!FORBIDDEN_OR_STALE_HEADERS.has(lower)) {
        headerMap.set(lower, String(value));
      }
    });
  }
  if (!headerMap.has('content-type') && status !== 204 && status !== 205 && status !== 304 && text.length > 0) {
    headerMap.set('content-type', contentType);
  }

  Object.defineProperties(xhr, {
    readyState: { configurable: true, get: () => currentState },
    status: { configurable: true, get: () => (currentState >= 2 ? status : 0) },
    statusText: { configurable: true, get: () => (currentState >= 2 ? statusText : '') },
    responseText: { configurable: true, get: () => (currentState >= 3 ? text : '') },
    response: { configurable: true, get: () => (currentState >= 3 ? text : '') },
    responseURL: { configurable: true, get: () => responseURL },
    getResponseHeader: {
      configurable: true,
      value: (name) => (currentState >= 2 ? headerMap.get(String(name).toLowerCase()) ?? null : null),
    },
    getAllResponseHeaders: {
      configurable: true,
      value: () =>
        currentState >= 2
          ? Array.from(headerMap.entries())
              .map(([k, v]) => `${k}: ${v}`)
              .join('\r\n') + (headerMap.size ? '\r\n' : '')
          : '',
    },
  });

  let recordedAvailability = false;
  queueMicrotask(() => {
    for (const nextState of [2, 3, 4]) {
      const cur = xhrStateMap.get(xhr);
      if (!cur || cur.generation !== ctx.generation || ctx.aborted || ctx.timedOut) return;
      currentState = nextState;
      xhr.dispatchEvent(new Event('readystatechange'));
      if (nextState === 4 && !recordedAvailability) {
        recordedAvailability = true;
        onAvailable?.();
      }
    }

    const curLoad = xhrStateMap.get(xhr);
    if (!curLoad || curLoad.generation !== ctx.generation || ctx.aborted || ctx.timedOut) return;
    xhr.dispatchEvent(createXhrProgressEvent('load', text.length, text.length));

    const curEnd = xhrStateMap.get(xhr);
    if (!curEnd || curEnd.generation !== ctx.generation || ctx.aborted || ctx.timedOut) return;
    xhr.dispatchEvent(createXhrProgressEvent('loadend', text.length, text.length));
  });
}

const MAX_RECENT_BRIDGE_IDS = 256;
let nextWorkerContextId = 0;

function attachWorkerMessageBridge(worker, { configStore, engine, logger, onCleanup = null }) {
  nextWorkerContextId += 1;
  const workerId = `w-${nextWorkerContextId}`;
  engine.registerWorkerContext?.(workerId, { epoch: engine.channelEpoch });
  const pendingRequests = new Map();
  const recentCompletedIds = new Set();
  let disposed = false;

  const markCompletedId = (id) => {
    if (recentCompletedIds.size >= MAX_RECENT_BRIDGE_IDS) {
      const oldest = recentCompletedIds.values().next().value;
      if (oldest !== undefined) recentCompletedIds.delete(oldest);
    }
    recentCompletedIds.add(id);
  };

  const finalizeRequest = (id, reqState, reason) => {
    if (!reqState || reqState.finalized) return false;
    reqState.finalized = true;
    pendingRequests.delete(id);
    markCompletedId(id);
    engine.adjustPendingWorkerRequests?.(-1);
    if (reason) {
      try {
        reqState.controller.abort(reason);
      } catch {
        // Ignore abort errors
      }
    }
    return true;
  };

  const cleanupBridge = () => {
    if (disposed) return;
    disposed = true;
    if (pendingRequests.size > 0) {
      const abortErr = createAbortError('Worker terminated');
      for (const [id, reqState] of Array.from(pendingRequests.entries())) {
        finalizeRequest(id, reqState, abortErr);
      }
    }
    worker.removeEventListener?.('message', onMessage);
    engine.unregisterWorkerContext?.(workerId);
    onCleanup?.();
  };

  if (typeof worker.terminate === 'function') {
    const prevTerminate = worker.terminate.bind(worker);
    worker.terminate = () => {
      cleanupBridge();
      return prevTerminate();
    };
  }

  // Intercept internal bridge messages before Twitch's message listeners see them.
  const onMessage = async (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === WORKER_READY_TYPE) {
      event.stopImmediatePropagation?.();
      return;
    }
    if (data.type === WORKER_CANCEL_TYPE) {
      event.stopImmediatePropagation?.();
      const reqState = pendingRequests.get(data.id);
      if (reqState) {
        finalizeRequest(data.id, reqState, createAbortError('Worker bridge request cancelled'));
      }
      return;
    }
    if (data.type !== WORKER_MSG_TYPE || disposed) return;

    event.stopImmediatePropagation();
    if (data.id === undefined || pendingRequests.has(data.id) || recentCompletedIds.has(data.id)) {
      return;
    }

    const reqState = {
      controller: new AbortController(),
      finalized: false,
      requestEpoch: engine.channelEpoch,
    };
    pendingRequests.set(data.id, reqState);
    engine.adjustPendingWorkerRequests?.(1);
    engine.beginWorkerRequest?.(workerId);
    engine.recordPlayerRequestIntercepted?.();

    let resultText = data.text;
    try {
      if (data.kind === 'master-proxy') {
        engine.recordHookEvent?.('masterProxyMessages');
        engine.recordHookEvent?.('masterWorker');
        engine.markWorkerMaster?.(workerId, extractChannelFromUrl(data.url));
        resultText = await (
          engine.tryAcquireCleanMaster?.(data.url, { signal: reqState.controller.signal, workerId }) ??
          engine.tryFetchMasterViaProxy(data.url, { signal: reqState.controller.signal })
        );
      } else if (data.kind === 'master') {
        engine.markWorkerMaster?.(workerId, extractChannelFromUrl(data.url));
        resultText = engine.processMasterPlaylist(data.url, data.text, {
          signal: reqState.controller.signal,
          workerId,
        });
      } else if (data.kind === 'media') {
        engine.recordHookEvent?.('mediaWorker');
        engine.markWorkerMedia?.(workerId);
        const result = await engine.processMediaPlaylist(data.url, data.text, {
          signal: reqState.controller.signal,
          workerId,
        });
        resultText = reqState.requestEpoch === engine.channelEpoch ? result : data.text;
      }
    } catch (err) {
      if (!disposed && !reqState.finalized && !reqState.controller.signal.aborted && err?.name !== 'AbortError') {
        logger.warn('Hooks', `Worker playlist processing error: ${err.message}`);
        const cfg = configStore.get();
        if (cfg.enabled && data.kind === 'media' && hasAdMarkers(data.text)) {
          resultText = rewriteMediaPlaylist(data.text, { strictMode: cfg.strictMode }).manifest;
        }
      }
    } finally {
      engine.endWorkerRequest?.(workerId);
      finalizeRequest(data.id, reqState, null);
    }

    if (disposed || reqState.controller.signal.aborted ||
        (data.kind === 'media' && reqState.requestEpoch !== engine.channelEpoch)) {
      return;
    }

    try {
      worker.postMessage({
        type: WORKER_RES_TYPE,
        id: data.id,
        text: resultText,
      });
      if (data.kind === 'master-proxy' && typeof resultText === 'string') {
        engine.recordHookEvent?.('workerMasterDelivered');
      } else if (data.kind === 'media' && typeof resultText === 'string' && resultText !== data.text) {
        engine.recordHookEvent?.('workerMediaDelivered');
      }
    } catch {
      engine.recordHookEvent?.('workerPostErrors');
      // Worker may be dead or terminated; leave no dangling state
    }
  };
  worker.addEventListener('message', onMessage);

  return cleanupBridge;
}

function sanitizePlaylistResponseHeaders(headers) {
  if (typeof Headers !== 'function') return headers;
  const out = new Headers(headers || undefined);
  out.delete('content-length');
  out.delete('content-encoding');
  out.delete('transfer-encoding');
  if (!out.has('content-type')) {
    out.set('content-type', 'application/vnd.apple.mpegurl');
  }
  return out;
}

/**
 * Installs document-start hooks on pageWindow.fetch, XMLHttpRequest, and Worker.
 */
export function installHooks({ pageWindow, configStore, engine, logger, now = Date.now, workerRuntimeRetryMs = 30_000 }) {
  const originalFetch = pageWindow.fetch;
  const nativeFetch = originalFetch.bind(pageWindow);
  const NativeWorker = pageWindow.Worker;
  const env = detectEnvironment();
  const firefoxMode = env.isFirefox;
  const cleanups = [];
  const workerBridgeCleanups = new Set();
  const workerOwnedCleanups = new Set();
  const attachOwnedWorkerBridge = (worker) => {
    let cleanup;
    cleanup = attachWorkerMessageBridge(worker, {
      configStore, engine, logger,
      onCleanup: () => workerBridgeCleanups.delete(cleanup),
    });
    if (cleanup) workerBridgeCleanups.add(cleanup);
    return cleanup;
  };
  let installedWorker = null;
  let installedFetch = null;

  const hookedFetch = async function hookedFetch(input, init) {
    const cfg = configStore.get();
    if (!cfg.enabled) {
      return nativeFetch(input, init);
    }

    const url = resolveFetchUrl(input, pageWindow?.location?.href);
    const method = getRequestMethod(input, init);
    const effectiveSignal = resolveEffectiveSignal(input, init);

    if (cfg.strictMode && isAdTrackingUrl(url)) {
      throwIfAborted(effectiveSignal);
      engine.recordPlayerRequestIntercepted?.();
      logger.debug('Hooks', `Blocked ad tracking request: ${formatSafeTrackingTarget(url)} (reason=ad-tracking-domain)`);
      return new Response(null, { status: 204 });
    }

    if (method !== 'GET') {
      return nativeFetch(input, init);
    }

    if (isUsherMasterUrl(url)) {
      throwIfAborted(effectiveSignal);
      engine.recordPlayerRequestIntercepted?.();
      engine.recordHookEvent?.('masterFetch');
      const cleanMaster = await (
        engine.tryAcquireCleanMaster?.(url, { signal: effectiveSignal }) ??
        engine.tryFetchMasterViaProxy(url, { signal: effectiveSignal })
      );
      throwIfAborted(effectiveSignal);
      if (cleanMaster !== null) {
        return new Response(cleanMaster, {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        });
      }

      const response = await nativeFetch(input, init);
      throwIfAborted(effectiveSignal);
      if (!response.ok) return response;

      const effectiveUrl = response.url ? resolveFetchUrl(response.url, pageWindow?.location?.href) : url;
      const text = await response.text();
      throwIfAborted(effectiveSignal);
      const processed = engine.processMasterPlaylist(effectiveUrl || url, text, { signal: effectiveSignal });
      throwIfAborted(effectiveSignal);
      return new Response(processed, {
        status: response.status,
        statusText: response.statusText,
        headers: sanitizePlaylistResponseHeaders(response.headers),
      });
    }

    if (isMediaPlaylistUrl(url)) {
      throwIfAborted(effectiveSignal);
      const requestEpoch = engine.channelEpoch;
      engine.recordPlayerRequestIntercepted?.();
      engine.recordHookEvent?.('mediaFetch');
      const response = await nativeFetch(input, init);
      throwIfAborted(effectiveSignal);
      if (!response.ok) return response;

      const effectiveUrl = response.url ? resolveFetchUrl(response.url, pageWindow?.location?.href) : url;
      const text = await response.text();
      throwIfAborted(effectiveSignal);
      if (requestEpoch !== undefined && requestEpoch !== engine.channelEpoch) {
        return new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers: sanitizePlaylistResponseHeaders(response.headers),
        });
      }
      let processed;
      if (isUsherMasterUrl(effectiveUrl)) {
        engine.recordHookEvent?.('redirectedMaster');
        const cleanMaster = await (
          engine.tryAcquireCleanMaster?.(effectiveUrl, { signal: effectiveSignal }) ??
          engine.tryFetchMasterViaProxy(effectiveUrl, { signal: effectiveSignal })
        );
        throwIfAborted(effectiveSignal);
        if (cleanMaster !== null) {
          return new Response(cleanMaster, {
            status: 200,
            headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
          });
        }
        processed = engine.processMasterPlaylist(effectiveUrl, text, { signal: effectiveSignal });
      } else {
        processed = await engine.processMediaPlaylist(effectiveUrl || url, text, {
          signal: effectiveSignal,
        });
        if (requestEpoch !== undefined && requestEpoch !== engine.channelEpoch) {
          return new Response(text, {
            status: response.status,
            statusText: response.statusText,
            headers: sanitizePlaylistResponseHeaders(response.headers),
          });
        }
      }
      throwIfAborted(effectiveSignal);
      return new Response(processed, {
        status: response.status,
        statusText: response.statusText,
        headers: sanitizePlaylistResponseHeaders(response.headers),
      });
    }

    const response = await nativeFetch(input, init);
    if (response?.ok && response.url && isUsherMasterUrl(response.url)) {
      throwIfAborted(effectiveSignal);
      engine.recordPlayerRequestIntercepted?.();
      engine.recordHookEvent?.('redirectedMaster');
      const cleanMaster = await (
        engine.tryAcquireCleanMaster?.(response.url, { signal: effectiveSignal }) ??
        engine.tryFetchMasterViaProxy(response.url, { signal: effectiveSignal })
      );
      throwIfAborted(effectiveSignal);
      if (cleanMaster !== null) {
        return new Response(cleanMaster, {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        });
      }
      const text = await response.text();
      throwIfAborted(effectiveSignal);
      const processed = engine.processMasterPlaylist(response.url, text, { signal: effectiveSignal });
      throwIfAborted(effectiveSignal);
      return new Response(processed, {
        status: response.status,
        statusText: response.statusText,
        headers: sanitizePlaylistResponseHeaders(response.headers),
      });
    }
    return response;
  };

  try {
  if (firefoxMode) {
    cleanups.push(installMainThreadFallbackHooks({
      pageWindow,
      hookedFetch,
      installXhr: () => cleanups.push(installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger })),
      logger,
    }));
  } else {
    pageWindow.fetch = hookedFetch;
    cleanups.push(installXhrHook({ pageWindow, nativeFetch, configStore, engine, logger }));
  }
  installedFetch = pageWindow.fetch;

  if (typeof NativeWorker === 'function') {
    if (firefoxMode) {
      const blobTracker = env.hasXrayWrappers ? createBlobSourceTracker(pageWindow) : null;
      const hookedWorker = createFirefoxSafeWorkerProxy(
        NativeWorker,
        (urlString, _workerOpts, inlineSource) => {
          const absoluteUrl = new URL(urlString, pageWindow.location.href).href;
          return {
            bootstrapCode: buildWorkerBootstrap(absoluteUrl, inlineSource),
            onWorkerCreated: (worker) =>
              attachOwnedWorkerBridge(worker),
          };
        },
        logger,
        {
          pageWindow,
          env,
          blobTracker,
          now,
          runtimeRetryMs: workerRuntimeRetryMs,
          onModeChange: (mode) => engine.setInterceptionMode?.(mode),
        }
      );
      pageWindow.Worker = hookedWorker;
      installedWorker = hookedWorker;
    } else {
      let standardFailures = 0;
      let standardCircuitOpen = false;
      let reportedRestricted = false;
      const standardRuntimeCircuit = createWorkerRuntimeCircuit({ now, cooldownMs: workerRuntimeRetryMs });

      const recordStandardFailure = () => {
        standardFailures += 1;
        if (standardFailures >= 2) {
          standardCircuitOpen = true;
          if (!reportedRestricted) {
            reportedRestricted = true;
            engine.setInterceptionMode?.('restricted-main-thread-only');
          }
        }
      };

      const HookedWorker = function HookedWorker(scriptURL, options) {
        const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
        const runtimeScope = getWorkerRuntimeScope(pageWindow);

        // Module workers cannot use importScripts(); pass them through unmodified.
        if (options?.type === 'module' || standardCircuitOpen || standardRuntimeCircuit.shouldPassThrough(urlString, runtimeScope)) {
          return new NativeWorker(scriptURL, options);
        }

        let worker;
        let managedBlob = null;
        let bootstrapReady = false;
        let countedFailure = false;
        let cleanedUp = false;

        const cleanupBlob = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          managedBlob?.cleanup();
          if (worker) {
            worker.removeEventListener?.('message', onReadyMsg);
          }
        };
        let workerCleanedUp = false;
        const cleanupWorker = () => {
          if (workerCleanedUp) return;
          workerCleanedUp = true;
          cleanupBlob();
          worker?.removeEventListener?.('error', onError);
          workerOwnedCleanups.delete(cleanupWorker);
        };

        const onReadyMsg = (event) => {
          if (event?.data?.type !== WORKER_READY_TYPE) return;
          bootstrapReady = true;
          standardRuntimeCircuit.markReady(urlString, runtimeScope);
          cleanupBlob();
          if (!standardCircuitOpen && standardRuntimeCircuit.getStatus().sourceCount === 0 && reportedRestricted) {
            reportedRestricted = false;
            engine.setInterceptionMode?.('worker-and-main');
          }
        };
        const onError = (event) => {
          if (!bootstrapReady) {
            // Isolate the failing worker URL immediately so the next spawn bypasses
            // wrapping instead of killing a second live player worker.
            standardRuntimeCircuit.markFatal(urlString, runtimeScope);
            if (!reportedRestricted) {
              reportedRestricted = true;
              engine.setInterceptionMode?.('restricted-main-thread-only');
            }
            cleanupBlob();
            if (!countedFailure) {
              countedFailure = true;
              recordStandardFailure();
            }
            const scheme = urlString.startsWith('blob:') ? 'blob:' : urlString.startsWith('data:') ? 'data:' : 'url';
            logger.warn('Hooks', `Wrapped Worker bootstrap failed before ready (${scheme}); isolating source for native passthrough`, {
              message: String(event?.message || event?.error?.message || 'bootstrap-error').slice(0, 160),
            });
            try {
              worker?.terminate?.();
            } catch {
              // Ignore terminate errors
            }
          } else if (isFatalMediaWorkerError(event)) {
            // Do not terminate an active Twitch worker. Restrict passthrough to
            // this worker source and permit one wrapped probe after cooldown.
            standardRuntimeCircuit.markFatal(urlString, runtimeScope);
            if (!reportedRestricted) {
              reportedRestricted = true;
              engine.setInterceptionMode?.('restricted-main-thread-only');
            }
            logger.warn('Hooks', 'Fatal media Worker runtime error detected; this page/source is temporarily isolated');
          }
        };

        try {
          const PageBlob = pageWindow?.Blob ?? Blob;
          const PageURL = pageWindow?.URL ?? URL;
          const absoluteUrl = new URL(urlString, pageWindow.location.href).href;
          const blob = new PageBlob([buildWorkerBootstrap(absoluteUrl)], {
            type: 'application/javascript',
          });
          managedBlob = createManagedBlobUrl(blob, { URLRef: PageURL, delayMs: 5000 });
          worker = new NativeWorker(managedBlob.url, options);
          worker.addEventListener('error', onError);
          worker.addEventListener('message', onReadyMsg);
          workerOwnedCleanups.add(cleanupWorker);

          if (typeof worker.terminate === 'function') {
            const nativeTerminate = worker.terminate.bind(worker);
            worker.terminate = () => {
              cleanupWorker();
              return nativeTerminate();
            };
          }

          attachOwnedWorkerBridge(worker);
        } catch (err) {
          standardRuntimeCircuit.markFatal(urlString, runtimeScope);
          cleanupBlob();
          if (worker) {
            worker.removeEventListener?.('error', onError);
          }
          if (!countedFailure) {
            countedFailure = true;
            recordStandardFailure();
          }
          try {
            worker?.terminate?.();
          } catch {
            // Ignore terminate errors
          }
          logger.warn('Hooks', `Worker wrap failed, falling back to native Worker: ${err.message}`);
          return new NativeWorker(scriptURL, options);
        }

        return worker;
      };

      pageWindow.Worker = HookedWorker;
      installedWorker = HookedWorker;

      try {
        pageWindow.Worker.prototype = NativeWorker.prototype;
      } catch {
        // Ignore prototype assignment errors on locked constructors.
      }
    }
  }
  } catch (error) {
    for (const cleanup of cleanups.reverse()) {
      try { cleanup?.(); } catch (cleanupError) {
        logger.warn('Hooks', `Partial hook cleanup failed: ${cleanupError?.message || cleanupError}`);
      }
    }
    if (pageWindow.fetch === installedFetch || pageWindow.fetch === hookedFetch) pageWindow.fetch = originalFetch;
    if (installedWorker && pageWindow.Worker === installedWorker) pageWindow.Worker = NativeWorker;
    throw error;
  }

  logger.info(
    'Hooks',
    `Installed fetch, XHR, and Worker hooks (env=${env.browserFamily}, xray=${env.hasXrayWrappers}, exportFn=${env.hasExportFunction}, cloneInto=${env.hasCloneInto}, strategy=${env.workerStrategy})`
  );
  const activeFetch = pageWindow.fetch;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const cleanup of [...workerBridgeCleanups]) {
      try { cleanup(); } catch (error) {
        logger.warn('Hooks', `Worker bridge cleanup failed: ${error?.message || error}`);
      }
    }
    workerBridgeCleanups.clear();
    for (const cleanup of [...workerOwnedCleanups]) {
      try { cleanup(); } catch (error) {
        logger.warn('Hooks', `Worker lifecycle cleanup failed: ${error?.message || error}`);
      }
    }
    workerOwnedCleanups.clear();
    for (const cleanup of cleanups.reverse()) {
      try { cleanup?.(); } catch (error) {
        logger.warn('Hooks', `Hook cleanup failed: ${error?.message || error}`);
      }
    }
    if (pageWindow.fetch === activeFetch) pageWindow.fetch = originalFetch;
    if (installedWorker && pageWindow.Worker === installedWorker) pageWindow.Worker = NativeWorker;
  };
}
