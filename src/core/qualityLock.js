/**
 * Prevents Twitch from downscaling stream quality when the browser tab is backgrounded.
 */
export class QualityLock {
  /**
   * @param {object} options
   * @param {{ debug?: Function, warn?: Function }} [options.logger]
   * @param {Document | null} [options.documentRef] Optional document reference for testing
   */
  constructor({ logger, documentRef } = {}) {
    this.logger = logger;
    this.documentRef =
      documentRef !== undefined ? documentRef : typeof document !== 'undefined' ? document : null;

    this.active = false;
    this.installed = false;

    this.hadOwnHidden = false;
    this.ownHiddenDescriptor = null;
    this.hiddenOverridden = false;

    this.hadOwnVisibility = false;
    this.ownVisibilityDescriptor = null;
    this.visibilityOverridden = false;

    this.visibilityListenerAdded = false;
    this.webkitListenerAdded = false;

    this.visibilityBlocker = (event) => {
      if (!this.active) return;
      event.stopImmediatePropagation();
    };
  }

  #hasPendingCleanup() {
    return (
      this.hiddenOverridden ||
      this.visibilityOverridden ||
      this.visibilityListenerAdded ||
      this.webkitListenerAdded
    );
  }

  setEnabled(enabled) {
    const next = Boolean(enabled);
    const pendingCleanup = this.#hasPendingCleanup();

    if (next) {
      if (this.active && this.installed) return;
    } else {
      if (!this.active && !this.installed && !pendingCleanup) return;
    }

    const doc = this.documentRef;
    if (!doc) {
      this.active = next;
      return;
    }

    if (next) {
      if (!this.active && pendingCleanup && !this.#restoreVisibility(doc)) {
        this.active = false;
        this.logger?.warn?.(
          'QualityLock',
          'Skipped re-install because previous visibility cleanup is still incomplete'
        );
        return;
      }
      const ok = this.#install(doc);
      this.active = ok;
      if (ok) {
        this.logger?.debug?.('QualityLock', 'Background quality forcelock enabled');
      }
    } else {
      this.active = false;
      this.#uninstall(doc);
      this.logger?.debug?.('QualityLock', 'Background quality forcelock disabled');
    }
  }

  #install(doc) {
    if (this.installed) return true;

    try {
      this.hadOwnHidden = Object.prototype.hasOwnProperty.call(doc, 'hidden');
      this.ownHiddenDescriptor = this.hadOwnHidden
        ? Object.getOwnPropertyDescriptor(doc, 'hidden') ?? null
        : null;

      this.hadOwnVisibility = Object.prototype.hasOwnProperty.call(doc, 'visibilityState');
      this.ownVisibilityDescriptor = this.hadOwnVisibility
        ? Object.getOwnPropertyDescriptor(doc, 'visibilityState') ?? null
        : null;

      if (this.ownHiddenDescriptor && this.ownHiddenDescriptor.configurable === false) {
        throw new TypeError('document.hidden is non-configurable');
      }
      if (this.ownVisibilityDescriptor && this.ownVisibilityDescriptor.configurable === false) {
        throw new TypeError('document.visibilityState is non-configurable');
      }

      Object.defineProperty(doc, 'hidden', {
        configurable: true,
        get: () => false,
      });
      this.hiddenOverridden = true;

      Object.defineProperty(doc, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      this.visibilityOverridden = true;

      doc.addEventListener('visibilitychange', this.visibilityBlocker, true);
      this.visibilityListenerAdded = true;

      doc.addEventListener('webkitvisibilitychange', this.visibilityBlocker, true);
      this.webkitListenerAdded = true;

      this.installed = true;
      return true;
    } catch (err) {
      this.#restoreVisibility(doc);
      this.logger?.warn?.('QualityLock', `Failed to install visibility override: ${err.message}`);
      return false;
    }
  }

  #restoreVisibility(doc) {
    const errors = [];

    if (this.hiddenOverridden) {
      try {
        if (this.hadOwnHidden && this.ownHiddenDescriptor) {
          Object.defineProperty(doc, 'hidden', this.ownHiddenDescriptor);
        } else {
          delete doc.hidden;
        }
        this.hiddenOverridden = false;
        this.hadOwnHidden = false;
        this.ownHiddenDescriptor = null;
      } catch (err) {
        errors.push(`hidden: ${err.message}`);
      }
    }

    if (this.visibilityOverridden) {
      try {
        if (this.hadOwnVisibility && this.ownVisibilityDescriptor) {
          Object.defineProperty(doc, 'visibilityState', this.ownVisibilityDescriptor);
        } else {
          delete doc.visibilityState;
        }
        this.visibilityOverridden = false;
        this.hadOwnVisibility = false;
        this.ownVisibilityDescriptor = null;
      } catch (err) {
        errors.push(`visibilityState: ${err.message}`);
      }
    }

    if (this.visibilityListenerAdded) {
      try {
        doc.removeEventListener('visibilitychange', this.visibilityBlocker, true);
        this.visibilityListenerAdded = false;
      } catch (err) {
        errors.push(`visibilitychange: ${err.message}`);
      }
    }

    if (this.webkitListenerAdded) {
      try {
        doc.removeEventListener('webkitvisibilitychange', this.visibilityBlocker, true);
        this.webkitListenerAdded = false;
      } catch (err) {
        errors.push(`webkitvisibilitychange: ${err.message}`);
      }
    }

    this.installed = this.#hasPendingCleanup();

    if (errors.length > 0) {
      this.logger?.warn?.(
        'QualityLock',
        `Partial failure restoring visibility descriptors: ${errors.join('; ')}`
      );
      return false;
    }
    return true;
  }

  #uninstall(doc) {
    if (!this.installed && !this.#hasPendingCleanup()) {
      return;
    }
    this.#restoreVisibility(doc);
  }

  destroy() {
    this.setEnabled(false);
    return !this.installed && !this.#hasPendingCleanup();
  }
}
