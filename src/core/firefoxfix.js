/**
 * Firefox (Gecko / Violentmonkey MV3) compatibility layer for WebWorkers,
 * Blob URL lifecycle management, and XrayWrapper-safe cross-realm Responses.
 */

const DEFAULT_FIREFOX_BLOB_REVOKE_DELAY_MS = 10000;
const DEFAULT_MAX_WRAP_FAILURES = 2;
const DEFAULT_WORKER_RUNTIME_RETRY_MS = 30_000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
export const WORKER_READY_TYPE = '__TWITCH_ADBLOCK_WORKER_READY__';

/**
 * Identifies uncaught worker failures that indicate the media/decoder runtime
 * itself is no longer trustworthy. Ordinary application errors remain
 * recoverable and do not open the worker interception circuit.
 */
export function isFatalMediaWorkerError(event) {
  let name = '';
  let message = '';
  try {
    name = String(event?.error?.name || '');
    message = String(event?.message || event?.error?.message || '');
  } catch {
    return false;
  }
  return (
    name === 'RuntimeError' ||
    /(?:^|\b)RuntimeError\b|index out of bounds|memory access out of bounds|finishFrame called without active frame/i.test(message)
  );
}

/**
 * Isolates post-bootstrap runtime failures to the affected worker script and
 * permits one wrapped probe after a bounded cooldown. A single decoder error
 * must not permanently disable interception for unrelated Twitch workers.
 */
export function createWorkerRuntimeCircuit({ now = Date.now, cooldownMs = DEFAULT_WORKER_RUNTIME_RETRY_MS } = {}) {
  const failures = new Map();
  const normalizeKey = (raw, scope = '') => {
    let normalized = '';
    try {
      const url = new URL(String(raw));
      // Blob URLs identify distinct worker script objects even when they share
      // an origin. Keep the opaque URL identity so one failed blob Worker does
      // not open passthrough for its same-origin peers.
      normalized = url.protocol === 'blob:' ? url.href : `${url.origin}${url.pathname}`;
    } catch {
      normalized = String(raw || 'unknown-worker');
    }
    return `${normalized}|page:${String(scope || '/')}`;
  };

  return {
    shouldPassThrough(raw, scope) {
      const key = normalizeKey(raw, scope);
      const state = failures.get(key);
      if (!state) return false;
      if (state.probeActive || now() < state.retryAt) return true;
      state.probeActive = true;
      return false;
    },
    markFatal(raw, scope) {
      const key = normalizeKey(raw, scope);
      if (!failures.has(key) && failures.size >= 24) {
        failures.delete(failures.keys().next().value);
      }
      failures.set(key, {
        retryAt: now() + Math.max(0, Number(cooldownMs) || 0),
        probeActive: false,
      });
    },
    markReady(raw, scope) {
      const key = normalizeKey(raw, scope);
      const state = failures.get(key);
      if (state?.probeActive) failures.delete(key);
    },
    markProbeFailed(raw, scope) {
      const key = normalizeKey(raw, scope);
      const state = failures.get(key);
      if (state?.probeActive) {
        state.probeActive = false;
        state.retryAt = now() + Math.max(0, Number(cooldownMs) || 0);
      }
    },
    getStatus() {
      return { sourceCount: failures.size, probeCount: [...failures.values()].filter((state) => state.probeActive).length };
    },
  };
}

export function getWorkerRuntimeScope(pageWindow) {
  try {
    return new URL(pageWindow?.location?.href || 'https://www.twitch.tv/').pathname || '/';
  } catch {
    return '/';
  }
}

/**
 * Detects browser and XrayWrapper environment using capability checks first,
 * with strict User-Agent fallback that avoids matching Chromium UAs.
 *
 * @param {object} [env]
 * @returns {{ isFirefox: boolean, hasXrayWrappers: boolean, browserFamily: string }}
 */
export function detectEnvironment(env = {}) {
  const hasExportFunction =
    typeof env.exportFunction === 'function' ||
    (env.exportFunction === undefined && typeof exportFunction === 'function');
  const hasCloneInto =
    typeof env.cloneInto === 'function' ||
    (env.cloneInto === undefined && typeof cloneInto === 'function');

  const ua =
    typeof env.userAgent === 'string'
      ? env.userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';

  const uaData =
    env.userAgentData !== undefined
      ? env.userAgentData
      : typeof navigator !== 'undefined'
        ? navigator.userAgentData
        : null;

  const hasChromiumUaData =
    Array.isArray(uaData?.brands) &&
    uaData.brands.some((b) => /Chrom|Edge|Brave|Opera|Vivaldi/i.test(b?.brand || ''));

  const isChromiumUa =
    /Chrome\/\d+|Chromium\/\d+|Edg\/\d+|OPR\/\d+|Vivaldi\/\d+|Brave\/\d+/i.test(ua);
  const isFirefoxUa = /Firefox\/\d+/i.test(ua) && !isChromiumUa && !hasChromiumUaData;

  let browserFamily = 'unknown';
  if (hasChromiumUaData || isChromiumUa) {
    browserFamily = 'chromium';
  } else if (isFirefoxUa) {
    browserFamily = 'firefox';
  }

  const isFirefox = browserFamily === 'firefox';
  const hasXrayWrappers = isFirefox && (hasExportFunction || hasCloneInto);
  const workerStrategy = hasXrayWrappers
    ? 'firefox-xray-safe'
    : isFirefox
      ? 'firefox-standard'
      : 'standard-wrapped';

  return {
    isFirefox,
    hasXrayWrappers,
    hasExportFunction,
    hasCloneInto,
    browserFamily,
    workerStrategy,
  };
}

/**
 * Detects Firefox / Gecko or XrayWrapper-sandboxed userscript environments.
 * @param {object} [env]
 * @returns {boolean}
 */
export function isFirefoxEnvironment(env) {
  return detectEnvironment(env).isFirefox;
}

/**
 * Safely exposes a sandbox function onto a page-context object when XrayWrappers
 * (exportFunction) are active, falling back to direct property assignment.
 */
export function exportToPage(fn, target, defineAs) {
  if (!target || typeof fn !== 'function') return fn;

  if (typeof exportFunction === 'function') {
    try {
      return defineAs
        ? exportFunction(fn, target, { defineAs })
        : exportFunction(fn, target);
    } catch {
      // Fall through to direct assignment if target is not Xray-wrapped.
    }
  }

  if (defineAs) {
    target[defineAs] = fn;
  }
  return fn;
}

/**
 * Wraps a Promise-like value into the target pageWindow's Promise realm when available.
 */
export function toPagePromise(pageWindow, promiseLike) {
  const PagePromise = pageWindow?.Promise || Promise;
  if (promiseLike instanceof PagePromise) {
    return promiseLike;
  }
  return new PagePromise((resolve, reject) => {
    Promise.resolve(promiseLike).then(resolve, reject);
  });
}

function cloneHeadersForPage(pageWindow, headers) {
  const PageHeaders = pageWindow?.Headers;
  if (!headers) return undefined;

  if (PageHeaders) {
    try {
      if (headers instanceof PageHeaders) {
        return headers;
      }
      const out = new PageHeaders();
      if (typeof headers.forEach === 'function') {
        headers.forEach((value, key) => {
          out.append(key, value);
        });
        return out;
      }
    } catch {
      // Fall back to plain [key, value] pairs
    }
  }

  try {
    return typeof headers.entries === 'function' ? [...headers.entries()] : headers;
  } catch {
    return undefined;
  }
}

/**
 * Safely converts a userscript-realm Response into a pageWindow.Response without
 * corrupting binary data, unnecessarily buffering streaming bodies, or masking errors.
 *
 * Fetch-spec limitations for reconstructed Responses:
 * Read-only properties (`url`, `redirected`, `type`) cannot be set on `new Response(...)`
 * and reflect defaults (`''`, `false`, `'default'`). Native unmodified responses already in
 * `pageWindow.Response` realm are returned directly without reconstruction.
 */
export function toPageResponse(pageWindow, response, logger) {
  const PageResponse = pageWindow?.Response;
  if (!PageResponse || !response || response instanceof PageResponse) {
    return response;
  }

  // Never touch opaque, opaqueredirect, status-0, or already-consumed responses.
  if (
    response.type === 'opaque' ||
    response.type === 'opaqueredirect' ||
    response.status === 0 ||
    response.bodyUsed
  ) {
    return response;
  }

  const status = typeof response.status === 'number' ? response.status : 200;
  const statusText = typeof response.statusText === 'string' ? response.statusText : '';
  const headers = cloneHeadersForPage(pageWindow, response.headers);

  // Spec-compliant null-body handling for 204, 205, 304.
  if (NULL_BODY_STATUSES.has(status)) {
    return new PageResponse(null, { status, statusText, headers });
  }

  // Prefer zero-buffering ReadableStream passthrough when cross-realm stream transfer succeeds.
  if (response.body) {
    try {
      return new PageResponse(response.body, { status, statusText, headers });
    } catch {
      // Cross-realm ReadableStream transfer not supported; fall through to ArrayBuffer conversion.
    }
  }

  // Propagate arrayBuffer() and PageResponse constructor errors honestly (never return consumed response).
  return response.arrayBuffer().then(
    (buffer) =>
      new PageResponse(buffer, {
        status,
        statusText,
        headers,
      }),
    (err) => {
      logger?.debug?.('FirefoxFix', `Cross-realm response read failed: ${err?.message || err}`);
      throw err;
    }
  );
}

/**
 * Manages the lifecycle of a userscript-created Blob URL so it is revoked
 * at most once, clears its fallback timer, and never touches foreign URLs.
 */
export function createManagedBlobUrl(
  blob,
  { URLRef = URL, delayMs = DEFAULT_FIREFOX_BLOB_REVOKE_DELAY_MS } = {}
) {
  const url = URLRef.createObjectURL(blob);
  let revoked = false;
  let timerId = null;

  const cleanup = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (revoked) return false;
    revoked = true;
    try {
      URLRef.revokeObjectURL(url);
    } catch {
      // Ignore revocation errors on already-cleaned URLs.
    }
    return true;
  };

  if (Number.isFinite(delayMs) && delayMs >= 0) {
    timerId = setTimeout(cleanup, delayMs);
    if (typeof timerId?.unref === 'function') {
      timerId.unref();
    }
  }

  return {
    url,
    cleanup,
    isRevoked: () => revoked,
  };
}

/**
 * Tracks JavaScript Blob instances created on pageWindow so Firefox Xray-sandboxed
 * blob: Workers can be wrapped inline without relying on cross-compartment
 * `importScripts(blob:...)` (which fails asynchronously with NetworkError).
 * Uses a WeakMap for Blob instances and a bounded TTL Map for active Blob URLs.
 */
export function createBlobSourceTracker(pageWindow, { maxEntries = 16, ttlMs = 30_000 } = {}) {
  const NativeBlob = pageWindow?.Blob;
  const PageURL = pageWindow?.URL;
  const ProxyCtor = pageWindow?.Proxy || (typeof Proxy === 'function' ? Proxy : null);

  if (
    typeof NativeBlob !== 'function' ||
    !PageURL ||
    typeof PageURL.createObjectURL !== 'function' ||
    !ProxyCtor
  ) {
    return {
      consume: () => null,
      size: () => 0,
    };
  }

  const blobToSource = new WeakMap();
  const urlToSource = new Map(); // url -> { source, timerId }

  const deleteUrlEntry = (url) => {
    const entry = urlToSource.get(url);
    if (!entry) return null;
    if (entry.timerId !== undefined) {
      clearTimeout(entry.timerId);
    }
    urlToSource.delete(url);
    return entry.source;
  };

  try {
    const BlobProxy = new ProxyCtor(NativeBlob, {
      construct(target, args, newTarget) {
        const instance = Reflect.construct(target, args, newTarget);
        try {
          const parts = args?.[0];
          const opts = args?.[1];
          const typeStr = opts?.type ? String(opts.type) : '';
          const isJsOrUntyped = !typeStr || /javascript|ecmascript/i.test(typeStr);
          if (
            isJsOrUntyped &&
            Array.isArray(parts) &&
            parts.length > 0 &&
            parts.every((p) => typeof p === 'string')
          ) {
            const combined = parts.join('');
            if (combined.length > 0 && combined.length <= 10 * 1024 * 1024) {
              blobToSource.set(instance, combined);
            }
          }
        } catch {
          // Ignore inspection errors on non-standard Blob arguments
        }
        return instance;
      },
    });
    pageWindow.Blob = BlobProxy;
  } catch {
    // Keep native Blob if non-writable
  }

  const nativeCreateObjectURL = PageURL.createObjectURL.bind(PageURL);
  const trackedCreateObjectURL = function trackedCreateObjectURL(obj) {
    const url = nativeCreateObjectURL(obj);
    try {
      const source = obj && typeof obj === 'object' ? blobToSource.get(obj) : null;
      if (typeof source === 'string' && typeof url === 'string' && url.startsWith('blob:')) {
        if (urlToSource.size >= maxEntries) {
          const oldestKey = urlToSource.keys().next().value;
          if (oldestKey) deleteUrlEntry(oldestKey);
        }
        const timerId = setTimeout(() => deleteUrlEntry(url), ttlMs);
        if (typeof timerId?.unref === 'function') {
          timerId.unref();
        }
        urlToSource.set(url, { source, timerId });
      }
    } catch {
      // Never break native createObjectURL
    }
    return url;
  };

  try {
    exportToPage(trackedCreateObjectURL, PageURL, 'createObjectURL');
  } catch {
    // Keep native createObjectURL if non-configurable
  }

  return {
    consume: (url) => {
      if (typeof url !== 'string') return null;
      return deleteUrlEntry(url);
    },
    size: () => urlToSource.size,
  };
}

/**
 * Wraps pageWindow.URL.revokeObjectURL so Blob URLs actively loading inside a
 * wrapped Worker are not revoked by Twitch before importScripts() can read them.
 * Foreign Blob URLs not associated with a wrapped Worker are revoked immediately.
 */
export function createBlobRevokeGuard(pageWindow, { maxDeferMs = 5000 } = {}) {
  const PageURL = pageWindow?.URL || (typeof URL !== 'undefined' ? URL : null);
  if (!PageURL || typeof PageURL.revokeObjectURL !== 'function') {
    return {
      protect: () => {},
      release: () => {},
    };
  }

  const nativeRevoke = PageURL.revokeObjectURL.bind(PageURL);
  const protectedUrls = new Set();
  const requestedRevokes = new Map(); // url -> timerId

  const performRevoke = (url) => {
    const timerId = requestedRevokes.get(url);
    if (timerId !== undefined) {
      clearTimeout(timerId);
      requestedRevokes.delete(url);
    }
    protectedUrls.delete(url);
    try {
      nativeRevoke(url);
    } catch {
      // Ignore already-revoked URLs
    }
  };

  const guardedRevoke = function guardedRevokeObjectURL(url) {
    const urlStr = url instanceof URL ? url.href : String(url ?? '');
    if (protectedUrls.has(urlStr)) {
      if (!requestedRevokes.has(urlStr)) {
        const timerId = setTimeout(() => performRevoke(urlStr), maxDeferMs);
        if (typeof timerId?.unref === 'function') {
          timerId.unref();
        }
        requestedRevokes.set(urlStr, timerId);
      }
      return;
    }
    nativeRevoke(url);
  };

  try {
    exportToPage(guardedRevoke, PageURL, 'revokeObjectURL');
  } catch {
    // Keep native revokeObjectURL if non-configurable
  }

  return {
    protect: (url) => {
      if (typeof url === 'string' && url.startsWith('blob:')) {
        protectedUrls.add(url);
      }
    },
    release: (url) => {
      if (!url) return;
      protectedUrls.delete(url);
      if (requestedRevokes.has(url)) {
        performRevoke(url);
      }
    },
  };
}

/**
 * Wraps Worker creation in a fail-safe proxy for Firefox + Violentmonkey MV3.
 */
export function createFirefoxSafeWorkerProxy(
  OriginalWorker,
  wrapWorkerScript,
  logger,
  options = {}
) {
  const pageWindow =
    options.pageWindow ?? (typeof unsafeWindow !== 'undefined' ? unsafeWindow : globalThis);
  const PageBlob = options.BlobRef ?? pageWindow?.Blob ?? Blob;
  const PageURL = options.URLRef ?? pageWindow?.URL ?? URL;
  const revokeDelayMs = options.revokeDelayMs ?? DEFAULT_FIREFOX_BLOB_REVOKE_DELAY_MS;
  const maxWrapFailures = options.maxWrapFailures ?? DEFAULT_MAX_WRAP_FAILURES;
  const runtimeCircuit = options.runtimeCircuit ?? createWorkerRuntimeCircuit({
    now: options.now ?? Date.now,
    cooldownMs: options.runtimeRetryMs ?? DEFAULT_WORKER_RUNTIME_RETRY_MS,
  });
  const revokeGuard = options.revokeGuard ?? createBlobRevokeGuard(pageWindow);
  const blobTracker = options.blobTracker ?? null;
  const env = options.env ?? detectEnvironment();
  const onModeChange = typeof options.onModeChange === 'function' ? options.onModeChange : null;
  const isReadyMessage =
    typeof options.isReadyMessage === 'function'
      ? options.isReadyMessage
      : (event) => event?.data?.type === WORKER_READY_TYPE;

  let wrapFailures = 0;
  let circuitOpen = false;
  let persistentPassthrough = false;
  let loggedPassthrough = false;
  let loggedRuntimeError = false;
  let interceptionMode = 'worker-and-main';
  let activeWrappedWorkers = 0;
  let readyWorkers = 0;
  let runtimeFailedWorkers = 0;
  let failedInitWorkers = 0;
  let nativePassthroughWorkers = 0;

  function setPassthroughMode(reason) {
    if (reason !== 'fatal-media-worker-runtime-error') persistentPassthrough = true;
    interceptionMode = 'restricted-main-thread-only';
    onModeChange?.(interceptionMode);
    if (!loggedPassthrough) {
      loggedPassthrough = true;
      logger?.warn?.('FirefoxFix', `Worker interception degraded to ${interceptionMode} (${reason})`);
    }
  }

  function restoreWorkerModeIfHealthy() {
    if (persistentPassthrough || circuitOpen || runtimeCircuit.getStatus().sourceCount > 0) return;
    if (interceptionMode === 'worker-and-main') return;
    interceptionMode = 'worker-and-main';
    onModeChange?.(interceptionMode);
  }

  function getInterceptionStatus() {
    let workerState = 'uninitialized';
    if (readyWorkers > 0) {
      workerState = 'ready';
    } else if (activeWrappedWorkers > 0) {
      workerState = 'uninitialized';
    } else if (runtimeFailedWorkers > 0) {
      workerState = 'runtime-failed';
    } else if (failedInitWorkers > 0) {
      workerState = 'init-failed';
    } else if (nativePassthroughWorkers > 0) {
      workerState = 'native-passthrough';
    }

    return {
      strategy: interceptionMode,
      workerState,
      activeWrappedWorkers,
      readyWorkers,
      failedInitWorkers,
      runtimeFailedWorkers,
      nativePassthroughWorkers,
      circuitOpen,
    };
  }

  function FirefoxSafeWorker(scriptURL, workerOptions) {
    const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
    const runtimeScope = getWorkerRuntimeScope(pageWindow);

    if (workerOptions?.type === 'module') {
      nativePassthroughWorkers += 1;
      return new OriginalWorker(scriptURL, workerOptions);
    }

    if (circuitOpen) {
      nativePassthroughWorkers += 1;
      return new OriginalWorker(scriptURL, workerOptions);
    }

    if (runtimeCircuit.shouldPassThrough(urlString, runtimeScope)) {
      nativePassthroughWorkers += 1;
      return new OriginalWorker(scriptURL, workerOptions);
    }

    // In Firefox + Violentmonkey MV3 (hasXrayWrappers), importScripts(blob:...) inside a
    // wrapped blob: Worker fails asynchronously with NetworkError. When we captured the
    // Blob's inline JS source, wrap it inline (zero importScripts(blob:)); otherwise
    // immediately pass through natively to avoid black-screen NetworkError.
    let inlineSource = null;
    if (env.isFirefox && env.hasXrayWrappers && urlString.startsWith('blob:')) {
      inlineSource = blobTracker?.consume(urlString) ?? null;
      if (!inlineSource) {
        nativePassthroughWorkers += 1;
        setPassthroughMode('xray-blob-worker');
        return new OriginalWorker(scriptURL, workerOptions);
      }
    }

    let worker = null;
    let managedBlob = null;
    let bootstrapReady = false;
    let countedFailure = false;
    let initErrorRemoved = false;
    let isWrappedActive = false;
    let isWorkerReady = false;
    const isBlobTarget = urlString.startsWith('blob:');

    const deactivateWorker = () => {
      if (isWrappedActive) {
        isWrappedActive = false;
        activeWrappedWorkers = Math.max(0, activeWrappedWorkers - 1);
      }
      if (isWorkerReady) {
        isWorkerReady = false;
        readyWorkers = Math.max(0, readyWorkers - 1);
      }
    };

    const cleanupInit = () => {
      managedBlob?.cleanup();
      if (isBlobTarget) {
        revokeGuard.release(urlString);
      }
      if (worker && !initErrorRemoved) {
        initErrorRemoved = true;
        worker.removeEventListener?.('message', onReadyMessage);
      }
    };

    const onReadyMessage = (event) => {
      if (!isReadyMessage(event)) return;
      if (!bootstrapReady) {
        bootstrapReady = true;
        runtimeCircuit.markReady(urlString, runtimeScope);
        if (isWrappedActive && !isWorkerReady) {
          isWorkerReady = true;
          readyWorkers += 1;
        }
        restoreWorkerModeIfHealthy();
      }
      cleanupInit();
    };

    const onError = (event) => {
      const msg = event?.message || 'unknown';
      const scheme = urlString.startsWith('blob:') ? 'blob:' : 'url';

      if (!bootstrapReady) {
        runtimeCircuit.markProbeFailed(urlString, runtimeScope);
        cleanupInit();
        deactivateWorker();
        if (!countedFailure) {
          countedFailure = true;
          failedInitWorkers += 1;
          wrapFailures += 1;
          if (wrapFailures >= maxWrapFailures) {
            circuitOpen = true;
            setPassthroughMode('circuit-breaker-open');
          }
          logger?.warn?.(
            'FirefoxFix',
            `Wrapped Worker init error (${scheme}): ${msg} (failures: ${wrapFailures}/${maxWrapFailures})`
          );
        }
        try {
          worker?.terminate?.();
        } catch {
          // Ignore terminate errors
        }
      } else if (isFatalMediaWorkerError(event)) {
        // Keep Twitch's current Worker under its own lifecycle control. Isolate
        // the bounded passthrough to this script identity; other workers stay
        // intercepted and this source gets one probe after the cooldown.
        deactivateWorker();
        runtimeFailedWorkers += 1;
        if (!circuitOpen) setPassthroughMode('fatal-media-worker-runtime-error');
        runtimeCircuit.markFatal(urlString, runtimeScope);
        logger?.warn?.('FirefoxFix', `Fatal media Worker runtime error detected (${scheme}); this page/source is temporarily isolated`);
      } else if (!loggedRuntimeError) {
        // Recoverable post-bootstrap errors do not disable the running bridge.
        loggedRuntimeError = true;
        logger?.debug?.('FirefoxFix', `Wrapped Worker runtime error (${scheme}): ${msg}`);
      }
    };

    try {
      const wrapped = wrapWorkerScript(urlString, workerOptions, inlineSource);
      if (!wrapped || typeof wrapped.bootstrapCode !== 'string') {
        nativePassthroughWorkers += 1;
        return new OriginalWorker(scriptURL, workerOptions);
      }

      const blobParts =
        typeof cloneInto === 'function'
          ? cloneInto([wrapped.bootstrapCode], pageWindow)
          : [wrapped.bootstrapCode];
      const blob = new PageBlob(blobParts, {
        type: 'application/javascript',
      });
      managedBlob = createManagedBlobUrl(blob, {
        URLRef: PageURL,
        delayMs: revokeDelayMs,
      });

      if (isBlobTarget) {
        revokeGuard.protect(urlString);
      }

      worker = new OriginalWorker(managedBlob.url, workerOptions);
      isWrappedActive = true;
      activeWrappedWorkers += 1;

      worker.addEventListener('error', onError);
      worker.addEventListener('message', onReadyMessage);

      if (typeof worker.terminate === 'function') {
        const nativeTerminate = worker.terminate.bind(worker);
        try {
          const wrappedTerminate = () => {
            cleanupInit();
            deactivateWorker();
            worker.removeEventListener?.('error', onError);
            return nativeTerminate();
          };
          exportToPage(wrappedTerminate, worker, 'terminate');
        } catch {
          // Keep native terminate if property is non-configurable
        }
      }

      wrapped.onWorkerCreated?.(worker);
      return worker;
    } catch (err) {
      runtimeCircuit.markProbeFailed(urlString, runtimeScope);
      cleanupInit();
      deactivateWorker();
      try {
        worker?.terminate?.();
      } catch {
        // Ignore terminate errors
      }
      if (!countedFailure) {
        countedFailure = true;
        failedInitWorkers += 1;
        wrapFailures += 1;
        if (wrapFailures >= maxWrapFailures) {
          circuitOpen = true;
          setPassthroughMode('sync-wrap-failures');
        }
      }
      logger?.warn?.(
        'FirefoxFix',
        `Worker wrap failed synchronously, falling back to native Worker: ${err?.message || err}`
      );
      nativePassthroughWorkers += 1;
      return new OriginalWorker(scriptURL, workerOptions);
    }
  }

  try {
    FirefoxSafeWorker.prototype = OriginalWorker.prototype;
  } catch {
    // Ignore prototype assignment errors on locked constructors.
  }

  const exported = exportToPage(FirefoxSafeWorker, pageWindow, 'Worker');
  exported.getInterceptionMode = () => interceptionMode;
  exported.getInterceptionStatus = getInterceptionStatus;
  return exported;
}

/**
 * Installs XrayWrapper-safe main-thread fetch and XHR fallback hooks for Firefox
 * so HLS manifest interception works even if the player runs off the Worker.
 */
export function installMainThreadFallbackHooks({ pageWindow, hookedFetch, installXhr, logger }) {
  const nativeFetch = pageWindow?.fetch;
  const xhrProto = pageWindow?.XMLHttpRequest?.prototype;
  const nativeXhr = xhrProto ? {
    open: xhrProto.open, send: xhrProto.send, abort: xhrProto.abort,
    setRequestHeader: xhrProto.setRequestHeader,
  } : null;
  try {
    const wrappedFetch = function firefoxSafeFetch(input, init) {
      const resultPromise = Promise.resolve(hookedFetch(input, init)).then((res) =>
        toPageResponse(pageWindow, res, logger)
      );
      return toPagePromise(pageWindow, resultPromise);
    };

    exportToPage(wrappedFetch, pageWindow, 'fetch');
  } catch (err) {
    logger?.warn?.('FirefoxFix', `Main-thread fetch fallback hook failed: ${err?.message || err}`);
  }

  try {
    installXhr();
    if (xhrProto && typeof exportFunction === 'function') {
      if (typeof xhrProto.open === 'function') {
        exportToPage(xhrProto.open, xhrProto, 'open');
      }
      if (typeof xhrProto.send === 'function') {
        exportToPage(xhrProto.send, xhrProto, 'send');
      }
      if (typeof xhrProto.abort === 'function') {
        exportToPage(xhrProto.abort, xhrProto, 'abort');
      }
    }
  } catch (err) {
    logger?.warn?.('FirefoxFix', `Main-thread XHR fallback hook failed: ${err?.message || err}`);
  }

  const installedFetch = pageWindow?.fetch;
  const installedXhr = xhrProto ? {
    open: xhrProto.open, send: xhrProto.send, abort: xhrProto.abort,
    setRequestHeader: xhrProto.setRequestHeader,
  } : null;
  return () => {
    if (pageWindow?.fetch === installedFetch) pageWindow.fetch = nativeFetch;
    if (!xhrProto || !nativeXhr || !installedXhr) return;
    for (const key of Object.keys(nativeXhr)) {
      if (xhrProto[key] === installedXhr[key]) xhrProto[key] = nativeXhr[key];
    }
  };
}
