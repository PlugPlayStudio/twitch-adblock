# 🚀 Twitch Adblock v2.1.1 – Stable

**PlugPlayStudio – Twitch Adblock `v2.1.1`** is a stability, reliability, and long-term memory-hardening release updating **`v2.1.0`** on the public `main` branch.

- **Version:** `2.1.1`
- **Build ID:** `aaf01136fe924b12`
- **Userscript (`twitch-adblock.user.js`):** `871036` bytes — SHA-256 `F33CAFBE8FA531FC69E60AA8B631E72409FDFE603B7BAED67572A89650798A33`
- **Metadata (`twitch-adblock.meta.js`):** `885` bytes — SHA-256 `12C2E230B7E525F2725DA399C8D8EB7A225ED05FF22CE2649A1BAE00F4CA78B0`
- **Previous Stable (Rollback):** [`v2.1.0`](https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.0) *(and [`v2.0.2`](https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.0.2) remains preserved)*
- **Diagnostic Beta Channel:** `beta` (`v2.1.0-beta.1`, completely separate and unchanged)

---

### 🛠️ Critical Fixes

- **Improved playback recovery:** Eliminated ghost recovery leases from failed `pbp-scenario-a` attempts so `stall-guard` is no longer blocked into spurious Safe Mode activation.
- **Fixed recovery coordinator conflicts:** Disjoint MSE timeline resync now claims ownership only immediately before mutating `video.currentTime` with a bounded `2500` ms lease and releases cleanly on failure.
- **Improved media timeline compatibility:** Cross-profile binary MPEG-TS / fMP4 PTS checks now run even when `#EXT-X-TWITCH-ELAPSED-SECS` matches, blocking multi-hour epoch jumps (e.g., `9392.027` s observed in live logs) before MSE injection. Risky `elapsed-secs-only` fallbacks (anchor-adjusted uptime, discontinuity mismatches, or prior disjoint gaps in the same epoch) are rejected and rotated.
- **Improved worker initialization and fallback handling:** Async pre-ready Worker bootstrap failures isolate the failing source immediately on the first error (`markFatal()`), log a redacted warning, and honestly switch `interceptionMode` to `restricted-main-thread-only` while keeping main-thread `fetch`/`XHR` ad blocking active.
- **Improved buffering detection:** `PlayerRegistry` now restarts an honest buffering observation (`post-seek-unready`) when `seeked` completes while `readyState < 3`.
- **Reduced repeated ineffective media handoffs:** Tracks consecutive clean-media deliveries on an actively playing video; after repeated stalled deliveries (`>= 2` repeats / `>= 3500` ms) with zero `currentTime` or `decodedFrames` advance, the handoff is invalidated, its profile is cooled down, and ad-blocking fallback continues while rotating candidates.

---

### ⚡ Performance & Long-Term Stability

- **Fixed a significant long-term memory retention issue:** Replaced unbounded `.then()` snapshot chaining inside `ConfigStore.#scheduleLockedReconcile()` with coalesced single-flight lock reconciliation (`_reconcileQueued`) that resets on completion and teardown.
- **Reduced retained heap from `54.25 MB` to `2.66 MB` in controlled stress testing** (1,000 simulated ad breaks, Node.js `--expose-gc`, `-95.1 %` retained heap).
- **Improved resource lifecycle management:** Verified teardown and bounded state in an accelerated 264-hour (11-day) lifecycle simulation *(simulation only — not real 11-day elapsed runtime)*.
- **Bounded internal caches and data structures:** Added FIFO limits (`<= 64` / `<= 500`) to 7 previously unbounded engine Maps/Sets, tightened `verifiedPtsProfileCache` scoping (`contextId`, container, init map, `20 s` TTL), and added a `60 s` TTL + mismatch eviction to `mp4InitInfoCache`.
- **Improved storage reliability:** Verified resilience against corrupt JSON and `QuotaExceededError` without interrupting playback or ad blocking.

---

### 🌐 Browser Compatibility

- **Improved Chromium and Firefox compatibility:** Automated and fixture-validated on **Chrome/159**, **Edge/159**, and **Firefox/162** (`ADR-020` 120s `PASS`, Multi-Tab `24/24 PASS`, Cosmetic `22/22` + Userscript `14/14 PASS`, plus Safe Mode E2E `PASS` in Chrome & Edge on `aaf01136fe924b12`).
- **Mobile and Quetta compatibility improvements and checks:** Verified code paths for `m.twitch.tv`, non-passive `touchstart` click-through blocking, `touch-action: none`, `env(safe-area-inset-*)`, dynamic viewport units (`100svh`/`100dvh`), responsive `@media (max-width: 640px)` layout, and optional-API fallbacks via `tests/phase09-quetta-mobile-compat.test.js` (`6/6 PASS`). **Note:** Quetta has **not** yet been tested on a real Android tablet (`P07-TABLET-QUETTA` remains open).
- **Improved handling of unsupported browser APIs:** Graceful operation when `GM_addValueChangeListener`, `BroadcastChannel`, or `navigator.locks` are unavailable.

---

### 🛡️ Reliability

- **Improved Automatic Safe Mode** with honest trigger tracking, active ad blocking throughout, and autonomous exit after sustained verified progress.
- **Improved autonomous playback recovery** across stalled playback, empty buffers, disjoint timelines, and Picture-by-Picture transitions while respecting manual user pauses.
- **Improved QualityLock protection** (`1920x1080 → 320x180 → 1920x1080` + `120.221 s` / `7,154` frames / `0` re-downgrades in headless Chrome; Edge reached `120.985 s` and restored `1920x1080` but presented only `342` frames under software `--disable-gpu`).
- **Improved statistics persistence** with CRDT v2 multi-tab sync (`206 === 206` browser restart persistence).
- **Preserved existing user settings** (`@name`, `@namespace`, `@updateURL`, `@downloadURL`, config keys, and stats schema unchanged).

---

### 🔄 Installation & Automatic Updates

- **Direct Install (`v2.1.1` Stable):** https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.user.js
- **Auto-Update Metadata (`@updateURL`):** https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.meta.js
- **Auto-Download (`@downloadURL`):** https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.user.js
- Existing `v2.1.0` Stable users can update directly through **Violentmonkey** or **Tampermonkey** without losing settings or ad statistics.
- **Rollback:** Disable `v2.1.1` and install [`v2.1.0`](https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.0) if needed.

---

### 🐛 Community Bug Reports

If you encounter any ad, black screen, buffering, freeze, overlay, Safe Mode, or counter issue, please open a GitHub Issue:

👉 **https://github.com/PlugPlayStudio/twitch-adblock/issues**

Please include:
- Browser and browser version
- Operating system or device
- Userscript manager and version
- Twitch Adblock version (`2.1.1`) and Build ID (`aaf01136fe924b12`)
- Affected Twitch channel
- Description of the problem and steps to reproduce
- Screenshot, if possible
- Redacted debug logs via the built-in **Copy Debug Logs** button

> **Tip:** Enable **Debug Logging** before reproducing the issue, copy the logs **immediately after** the error occurs (before reloading or switching channels), and review them for any sensitive data before posting publicly. No telemetry or automatic uploads exist.

---

### ⚠️ Known Limitations

- **Native worker interception limitations:** When a browser blocks or fails Worker bootstrap and falls back to an unwrapped native Worker, `self.fetch()` inside that Worker runs outside the page realm and cannot be intercepted by userscript hooks (reported honestly as `restricted-main-thread-only`).
- **Remaining browser-specific validation gaps:**
  - Real-device **Quetta** validation on an Android tablet (`P07-TABLET-QUETTA`) has not been performed.
  - On final build `aaf01136fe924b12`, the Firefox Safe-Mode E2E run was canceled mid-run (previous `v2.1.1` build `8c22e814aee00498` passed all 3 browsers), Edge QualityLock E2E reported `342 < 3400` presented frames under software `--disable-gpu`, and Firefox QualityLock E2E was not executed.
- **Potential occasional buffering or playback issues:** Strict sequence-aligned HLS GAP fallback may pause playback when all Twitch backup profiles serve ads simultaneously.
- **Real-world Twitch behavior may vary:** No guarantee of 100% ad-free or error-free playback.
- **Eleven-day continuous real-world operation has not been verified:** Long-term reliability was validated via accelerated simulation, not 11 days of real elapsed runtime.
- **Release Governance:** Explicitly authorized for Stable publication by the Product Owner while keeping technical integrity honestly separated from the **10 open external live validation blockers** (`P05-23`, `07.06.2`, `07.06.3`, `07.06.4-live`, `P07-TABLET-QUETTA`, `P07-NATIVE-FULLSCREEN`, `P07-PBP-SCENARIO-A-LIVE`, `P07-LIVE-ELIASN97-TIMELINE`, `P07-LIVE-ELIASN97-OVERLAYS`, `P07-LIVE-ELIASN97-COUNTER`). Automated Completion Gate: `Technical Integrity: PASS`, `Current Build Evidence: VALID (stale=0, invalid=0, buildErrors=0)`, `Structural Errors: 0`, `Release Approval: BLOCKED` (10 open external blockers preserved).
