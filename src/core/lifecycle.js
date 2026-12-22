/**
 * Owns resources created by one application/component lifecycle.
 * Cleanup is idempotent and isolates failures so later resources are released.
 */
export class LifecycleScope {
  constructor({ onCleanupError = null } = {}) {
    this.disposers = new Set();
    this.closed = false;
    this.onCleanupError = onCleanupError;
  }

  defer(disposer) {
    if (typeof disposer !== 'function') return () => {};
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      this.disposers.delete(release);
      disposer();
    };
    if (this.closed) {
      try { release(); } catch (error) { this.#reportCleanupError(error); }
    } else {
      this.disposers.add(release);
    }
    return release;
  }

  listen(target, type, listener, options) {
    if (!target?.addEventListener || !target?.removeEventListener) return () => {};
    target.addEventListener(type, listener, options);
    return this.defer(() => target.removeEventListener(type, listener, options));
  }

  timeout(callback, delay, timerHost = globalThis) {
    if (this.closed) return null;
    const id = timerHost.setTimeout(() => {
      this.disposers.delete(release);
      if (this.closed) return;
      active = false;
      callback();
    }, delay);
    let active = true;
    const release = this.defer(() => {
      if (active) timerHost.clearTimeout(id);
      active = false;
    });
    return id;
  }

  interval(callback, delay, timerHost = globalThis) {
    if (this.closed) return null;
    const id = timerHost.setInterval(callback, delay);
    this.defer(() => timerHost.clearInterval(id));
    return id;
  }

  observe(observer, target, options) {
    if (!observer || !target) return observer;
    observer.observe(target, options);
    this.defer(() => observer.disconnect());
    return observer;
  }

  ownController(controller = new AbortController()) {
    this.defer(() => {
      if (!controller.signal.aborted) controller.abort(new Error('Lifecycle ended'));
    });
    return controller;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const resources = [...this.disposers].reverse();
    this.disposers.clear();
    for (const release of resources) {
      try { release(); } catch (error) { this.#reportCleanupError(error); }
    }
  }

  #reportCleanupError(error) {
    try { this.onCleanupError?.(error); } catch {
      // Diagnostic callbacks must not prevent release of remaining resources.
    }
  }

  get size() {
    return this.disposers.size;
  }
}
