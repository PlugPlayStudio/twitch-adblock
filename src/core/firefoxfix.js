/**
 * Firefox (Gecko / Violentmonkey MV3) compatibility layer for blob: WebWorkers
 * and XrayWrapper-safe main-thread fetch/XHR fallback hooks.
 */

const BLOB_REVOKE_DELAY_MS = 10000;

/**
 * Detects Firefox / Gecko or XrayWrapper-sandboxed userscript environments.
 * @returns {boolean}
 */
export function isFirefoxEnvironment() {
  if (typeof exportFunction === 'function') {
    return true;
  }
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  return /Firefox\/\d+/i.test(ua) || /Gecko\/\d+/i.test(ua);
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

function toPagePromise(pageWindow, promiseLike) {
  const PagePromise = pageWindow?.Promise || Promise;
  if (promiseLike instanceof PagePromise) {
    return promiseLike;
  }
  return new PagePromise((resolve, reject) => {
    Promise.resolve(promiseLike).then(resolve, reject);
  });
}

function toPageResponse(pageWindow, response) {
  const PageResponse = pageWindow?.Response;
  if (!PageResponse || !response || response instanceof PageResponse) {
    return response;
  }

  try {
    return response.text().then(
      (bodyText) =>
        new PageResponse(bodyText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
    );
  } catch {
    return response;
  }
}

/**
 * Wraps Worker creation in a fail-safe proxy for Firefox + Violentmonkey MV3.
 * Handles unsafeWindow / exportFunction compatibility, defers blob URL revocation
 * to avoid Worker load races, logs [WARN][FirefoxFix] on wrap failure, and
 * falls back cleanly to the native Worker so playback never stalls on black screen.
 *
 * @param {typeof Worker} OriginalWorker
 * @param {(scriptUrl: string, options?: WorkerOptions) => { bootstrapCode: string, onWorkerCreated?: (worker: Worker) => void } | null} wrapWorkerScript
 * @param {{ warn?: (scope: string, message: string, data?: unknown) => void }} [logger]
 * @returns {typeof Worker}
 */
export function createFirefoxSafeWorkerProxy(OriginalWorker, wrapWorkerScript, logger) {
  const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : globalThis;
  const PageBlob = pageWindow?.Blob || Blob;
  const PageURL = pageWindow?.URL || URL;

  function FirefoxSafeWorker(scriptURL, options) {
    const urlString = scriptURL instanceof URL ? scriptURL.href : String(scriptURL);

    if (options?.type === 'module') {
      return new OriginalWorker(scriptURL, options);
    }

    let worker = null;
    let wrapperUrl = null;

    try {
      const wrapped = wrapWorkerScript(urlString, options);
      if (!wrapped || typeof wrapped.bootstrapCode !== 'string') {
        return new OriginalWorker(scriptURL, options);
      }

      const blob = new PageBlob([wrapped.bootstrapCode], {
        type: 'application/javascript',
      });
      wrapperUrl = PageURL.createObjectURL(blob);
      worker = new OriginalWorker(wrapperUrl, options);

      // Defer revocation in Firefox so the Worker thread finishes reading the blob URL.
      setTimeout(() => {
        try {
          PageURL.revokeObjectURL(wrapperUrl);
        } catch {
          // Ignore revocation errors on already-cleaned URLs.
        }
      }, BLOB_REVOKE_DELAY_MS);

      worker.addEventListener(
        'error',
        (event) => {
          logger?.warn?.(
            'FirefoxFix',
            `Wrapped Worker runtime error (${urlString.startsWith('blob:') ? 'blob:' : 'url'}): ${event?.message || 'unknown'}`
          );
        },
        { once: true }
      );

      wrapped.onWorkerCreated?.(worker);
      return worker;
    } catch (err) {
      if (wrapperUrl) {
        try {
          PageURL.revokeObjectURL(wrapperUrl);
        } catch {
          // Ignore cleanup errors.
        }
      }
      logger?.warn?.(
        'FirefoxFix',
        `blob: Worker wrap failed, falling back to native Worker: ${err?.message || err}`
      );
      return new OriginalWorker(scriptURL, options);
    }
  }

  try {
    FirefoxSafeWorker.prototype = OriginalWorker.prototype;
  } catch {
    // Ignore prototype assignment errors on locked constructors.
  }

  return exportToPage(FirefoxSafeWorker, pageWindow, 'Worker');
}

/**
 * Installs XrayWrapper-safe main-thread fetch and XHR fallback hooks for Firefox
 * so HLS manifest interception works even if the player runs off the Worker.
 *
 * @param {object} params
 * @param {Window} params.pageWindow
 * @param {(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>} params.hookedFetch
 * @param {() => void} params.installXhr
 * @param {{ warn?: (scope: string, message: string) => void }} [params.logger]
 */
export function installMainThreadFallbackHooks({ pageWindow, hookedFetch, installXhr, logger }) {
  try {
    const wrappedFetch = function firefoxSafeFetch(input, init) {
      const resultPromise = Promise.resolve(hookedFetch(input, init)).then((res) =>
        toPageResponse(pageWindow, res)
      );
      return toPagePromise(pageWindow, resultPromise);
    };

    exportToPage(wrappedFetch, pageWindow, 'fetch');
  } catch (err) {
    logger?.warn?.('FirefoxFix', `Main-thread fetch fallback hook failed: ${err?.message || err}`);
  }

  try {
    installXhr();
    const xhrProto = pageWindow?.XMLHttpRequest?.prototype;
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
}
