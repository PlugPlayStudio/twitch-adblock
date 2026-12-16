/**
 * Prevents Twitch from downscaling stream quality when the browser tab is backgrounded.
 */
export class QualityLock {
  constructor({ logger }) {
    this.logger = logger;
    this.active = false;
    this.installed = false;

    this.originalHiddenDescriptor = null;
    this.originalVisibilityDescriptor = null;

    this.visibilityBlocker = (event) => {
      if (!this.active) return;
      event.stopImmediatePropagation();
    };
  }

  setEnabled(enabled) {
    if (enabled === this.active) return;
    this.active = Boolean(enabled);

    if (typeof document === 'undefined') return;

    if (this.active) {
      this.#install();
      this.logger.debug('QualityLock', 'Background quality forcelock enabled');
    } else {
      this.#uninstall();
      this.logger.debug('QualityLock', 'Background quality forcelock disabled');
    }
  }

  #install() {
    if (this.installed) return;

    try {
      this.originalHiddenDescriptor =
        Object.getOwnPropertyDescriptor(Document.prototype, 'hidden') ??
        Object.getOwnPropertyDescriptor(document, 'hidden');

      this.originalVisibilityDescriptor =
        Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState') ??
        Object.getOwnPropertyDescriptor(document, 'visibilityState');

      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false,
      });

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });

      document.addEventListener('visibilitychange', this.visibilityBlocker, true);
      document.addEventListener('webkitvisibilitychange', this.visibilityBlocker, true);
      this.installed = true;
    } catch (err) {
      this.logger.warn('QualityLock', `Failed to install visibility override: ${err.message}`);
    }
  }

  #uninstall() {
    if (!this.installed) return;

    try {
      if (this.originalHiddenDescriptor) {
        Object.defineProperty(document, 'hidden', this.originalHiddenDescriptor);
      } else {
        delete document.hidden;
      }

      if (this.originalVisibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', this.originalVisibilityDescriptor);
      } else {
        delete document.visibilityState;
      }

      document.removeEventListener('visibilitychange', this.visibilityBlocker, true);
      document.removeEventListener('webkitvisibilitychange', this.visibilityBlocker, true);
    } catch (err) {
      this.logger.warn('QualityLock', `Failed to restore visibility descriptors: ${err.message}`);
    } finally {
      this.installed = false;
    }
  }
}
