# Changelog

All notable public changes to **PlugPlayStudio – Twitch Adblock** are documented in this file.

## [2.1.1] – 2026-12-23 *(Stable Release — `aaf01136fe924b12`)*

> **Official Stable Release.** Published on `main` replacing **`v2.1.0`** by explicit Product Owner release authorization (keeping the 10 external live validation blockers honestly documented). Artifact: `userscript/twitch-adblock.user.js` (`871036` bytes, SHA-256 `F33CAFBE8FA531FC69E60AA8B631E72409FDFE603B7BAED67572A89650798A33`), metadata: `userscript/twitch-adblock.meta.js` (`885` bytes, SHA-256 `12C2E230B7E525F2725DA399C8D8EB7A225ED05FF22CE2649A1BAE00F4CA78B0`). Rollback tags `v2.1.0` / `v2.0.2` and separate `beta` channel (`v2.1.0-beta.1`) remain preserved. `@namespace`, `@updateURL`, `@downloadURL`, and stored stats/settings remain unchanged.

### ⚡ 11-Day Reliability & Memory-Leak Fix
- **Fixed `51.6 MB` Promise-Chain Memory Leak in `ConfigStore.#scheduleLockedReconcile()`:** Replaced unbounded `.then()` snapshot chaining (which retained every `committedSnapshot` across rapid stat writes — `54.25 MB` after 1,000 ad breaks, `53.93 MB` even after `destroy()`) with coalesced single-flight lock reconciliation (`_reconcileQueued`) that resets `_pendingLockReconcile` on completion and teardown (`54.25 MB → 2.66 MB` retained after GC).
- **Bounded Long-Lived Engine Maps/Sets & `mp4InitInfoCache` TTL:** Added FIFO bounds (`<= 64` / `<= 500`) to `recoveryContextKeysByMediaContext`, `postAdRecoveryGenerationByContext`, `postAdRecoveryMetaByContext`, `lastCleanMasterReacquireAtByContext`, `lastDeliveredCleanHandoffAtByContext`, `lastProcessedAdBreakKeyByContext`, and `adBreakSafeFallbackSeen`, plus a `60` s TTL and mismatch eviction on `mp4InitInfoCache`.
- **Hardened `binary PTS unknown` Gating:** Rejects `elapsed-secs-only` fallback on active decoded timelines when `adjustedViaAnchor` was needed, `discontinuitySequence` differs, or a prior disjoint MSE timeline gap occurred in the same channel epoch.
- **Immediate Honest Worker Fallback Status:** On async pre-ready Worker bootstrap failure, `interceptionMode` now flips immediately to `restricted-main-thread-only` on the 1st isolated Worker (instead of waiting for a 2nd failure). *(Browser sandbox note: unwrapped native Worker-internal `self.fetch()` cannot be intercepted by page-realm userscripts.)*

### 🐛 Bug Fixes
- **Recovery Coordinator Deadlock (`pbp-scenario-a` vs. `stall-guard`):** `#tryRecoverDisjointTimelineBuffer()` now claims ownership only immediately before mutating `video.currentTime` (bounded `2500` ms lease, released on failure), and `recovery-failed-side-preserved` immediately releases any ghost `pbp-scenario-a` lease so `stall-guard` is no longer blocked into spurious Safe Mode activation.
- **9392s MSE Timeline Epoch Mismatch Protection:** Cross-profile binary MPEG-TS/fMP4 PTS probing now runs even when `#EXT-X-TWITCH-ELAPSED-SECS` reports matching broadcast uptime (hard-rejecting proven binary mismatches before MSE injection while keeping CORS/unavailable probes non-blocking as `elapsed-secs-only`). Profile cooldowns now also evict matching `verifiedPtsProfileCache` and pending `cleanMediaPreparationsByContext` entries.
- **Scoped PTS Verification Cache & Honest Verification Labels:** `verifiedPtsProfileCache` keys now include `contextId`, container extensions, and `#EXT-X-MAP` init identities with a tightened `20` s TTL; handoffs accepted solely via `ELAPSED-SECS` when binary PTS is unavailable are explicitly tagged `elapsed-secs-only` rather than `verified`.
- **Repeated Clean-Handoff Stall Detection:** Tracks consecutive clean-media deliveries on an actively playing (non-paused, non-user-paused, non-seeking) `<video>` element; after `>= 2` stalled repeat deliveries over `>= 3500` ms with zero `currentTime`/`decodedFrames` progress, the handoff is invalidated, its profile is cooled down, `decoder-stall` is recorded, and ad-blocking fallback continues while rotating candidates.
- **Chromium Worker Bootstrap Isolation:** Calls `standardRuntimeCircuit.markFatal()` on the first pre-ready Worker bootstrap failure (fixing the previous no-op `markProbeFailed()` on first occurrence) and logs a redacted warning so retries pass through natively while main-thread `fetch`/`XHR` ad blocking remains active.
- **Post-Seek Buffering Continuity:** `PlayerRegistry` now restarts an honest buffering observation (`post-seek-unready`) when `seeked` completes with `readyState < 3`.

### 🧪 Testing & Validation (Local)
- `npm run check`: `22/22 PASS`.
- `npm test`: `411/411 PASS` (including 8 new targeted hotfix tests in `tests/hotfix-v210-gtimetv.test.js`).
- `npm run test:backend`: `10/10 PASS`.
- Real headless browser suites on `8c22e814aee00498` (`A960DC86…`):
  - `ADR-020` 120s handoff validation: Chrome/159, Edge/159, Firefox/162 `PASS` (`0/0` transition drops, `Δ=0.000 pp`).
  - Autonomous 10-step Safe Mode & Recovery E2E: Chrome/159, Edge/159, Firefox/162 `PASS` (`smEnter=true`, `smExit=true`, `adInSm=true`, `kick=false`, `122.237–122.293 s`).
  - Cosmetic & Userscript validation: Chrome/159, Edge/159, Firefox/162 `22/22` + `14/14 PASS`.
  - Controlled buffering/GAP benchmark: `firstFrameMs=36 ms` (`43 ms` on prior `24042286`), `totalBufferingMs=252 ms` (`264 ms`), `heapMB=5.5 MB` (`5.5 MB`).
- Live Twitch validation (`gtimetv` and unconfirmed Reddit report) remains pending; all 10 existing external live release blockers stay documented.

---

## [2.1.0] – 2026-12-23 *(Stable Release — `79ad9c0f39927dc1`)*

> **Major Stability & Playback Update.** Public stable release replacing **`v2.0.2`** on `main`. Artifact: `userscript/twitch-adblock.user.js` (`857765` bytes, SHA-256 `4FAF6C3750A8A6CD3ECA91FD0D1303C63C027E0FC2181B782259BCD61AFB1DE0`), metadata: `userscript/twitch-adblock.meta.js` (`885` bytes, SHA-256 `F7334430DECC581657ADADA0BFFFB22F5A50AD95F9C4D34AF930E3C477B19E0F`). Rollback tag `v2.0.2` and separate `beta` channel (`v2.1.0-beta.1`) remain preserved.

### ✨ New Features
- **Automatic Safe Mode & Playback Watchdog:** Context-scoped health monitoring that activates automatically on repeated verified faults, preserves ad blocking throughout, and exits automatically after sustained verified playback progress with anti-flapping hysteresis.
- **Autonomous Playback Recovery:** Bounded stall, black-screen, empty-buffer, and disjoint MSE timeline resync recovery plus passive observation when retry budgets are exhausted.
- **Persistent Ad Statistics (v2 CRDT Schema):** Lifetime confirmed total separated from per-tab session count, conflict-free multi-tab merge, compaction watermarks, and cross-tab manual reset propagation.
- **Multi-Player & MediaContext Isolation:** Dedicated tracking of main and Picture-by-Picture side (`pbp-side`) players, workers, clean candidates, and recovery leases.
- **Public `v2.1.0` Bug Report Form:** Added `.github/ISSUE_TEMPLATE/bug-report.yml` alongside the existing diagnostic beta template.

### 🎨 User Interface
- **Liquid Glass UI 2.0 (Design-Freeze):** Redesigned translucent Shadow DOM control center (`#twitch-adblock-ui-host`) with specular highlights, refined typography, responsive mobile/tablet sizing, theater-mode and fullscreen support, and `PlugPlayStudio · Buy Me a Coffee` branding.
- **Personalization:** HEX/RGB/preset accent color picker with live preview, Performance Mode, Reduced Motion, and persistent floating pill position.
- **Honest Live Status States:** Explicit states including `Live · No Ads Detected`, `Ad Detected`, `Blocking Ad`, `Ad Blocked`, `Blocking Unconfirmed`, `Recovering Playback`, `Recovery Timed Out`, `Ad Slot Gap Active`, `Side-Player Ad Active`, `Ad Blocking Failed`, and a dedicated Watchdog/Safe Mode indicator (`Safe Mode Active · <reason>`, `Playback Issue Detected`, `Recovery Active`, `Playback Recovered`).

### 🛡️ Ad Blocking Improvements
- Stronger Pre-Roll and Mid-Roll clean-candidate acquisition across multiple backup profiles (`embed`, `popout`, `autoplay`, `picture-by-picture`, `android`).
- Improved `#EXT-X-MAP` initialization equivalence, binary fMP4/MPEG-TS PTS compatibility checks where available, and sequence-aligned HLS GAP fallback when no clean source is available.
- Strengthened cosmetic filtering and click-through protection against transparent ad layers, advertiser CTAs (`Weitere Informationen`, `Learn More`, `More Information`, `Visit Advertiser`), commercial-break overlays, and `video-ad-label` / `video-ad-countdown` elements while protecting player controls, chat, dialogs, and subscriptions.
- Legacy `mute-keep` configs migrate cleanly to `stream-continuity`.

### ⚡ Performance Improvements
- Skips pure Twitch chat-message subtrees (`chat-scroller`, `chat-scrollable-area__message-container`, `[role="log"]`) during cosmetic DOM scanning while keeping chat promos and player overlays active.
- Adaptive wait budgets tuned against measured buffer ahead to reduce avoidable buffering and GAP fallbacks (`0/6 → 5/6` clean handoffs and `7 → 2` GAPs in controlled Chrome benchmarks).
- Strictly bounded caches, registries, event maps (`<= 200` keys per metric, `<= 64` tab counters), and log ring buffer (`<= 2000` entries / `4 MB`) with event-driven updates and clean `destroy()` teardown.

### 🔄 Playback & Recovery
- Added disjoint MSE timeline gap resync with strict safety guards and bounded confirmation windows.
- Expanded manual-pause protection across player UI, keyboard, media keys, `MediaSession`, Picture-in-Picture, fullscreen, theater mode, background tabs, and unknown pause origins (`unknown-preserved`).
- Fixed `stability-monitoring` and `skipped-paused` transitions in `#stopPostAdRecovery()` so successful recoveries and intentional pauses are no longer recorded as recovery failures.
- Added a passive read-only stability monitor after retry-budget exhaustion so recovery never wedges permanently once clean playback returns.
- Enforced disjoint-timeline and player-validity checks inside the ad-break `stall-guard` before reporting healthy progress.

### 🛟 Automatic Safe Mode
- Activates only on repeated verified faults (`repeated-recovery-failure`, `decoder-stall`, `recurring-timeline-incompatibility`, `repeated-auto-pause`, `unresolved-recovery-conflict`) — never on healthy playback, short buffering, or user pauses.
- Never disables ad blocking or authorizes ad passthrough.
- Logs cause, activation, recovery outcome, and exit clearly inside the manual Copy/Paste debug report.
- Verified fully autonomously (end-to-end entry, active ad blocking, playback recovery with `kick=false`, exit, and `> 122 s` continuous playback) in Chrome, Edge, and Firefox.

### 🎯 QualityLock
- Context-isolated quality preservation and restoration across `auto`, `source`, `1080p60`, `720p60`, `480p`, manual overrides, channel switches, player replacements, user pauses, and network errors.
- Defers speculative quality restores while Safe Mode or an active ad break is in progress and resumes cleanly once Safe Mode exits.

### 📊 Ad Statistics
- Replaced scalar `Math.max()` merge with a conflict-free CRDT v2 state (`baseCounts`, LWW-Element-Set event keys with refute tombstones, `metricEvents`, `tabCounters`, `tabCompactedWatermark`, `tabId` rotation, and `resetGeneration`).
- Added `navigator.locks` post-write reconciliation, `BroadcastChannel` sync, `pagehide` flush, and `GM_addValueChangeListener` / `GM_removeValueChangeListener` support (with clean teardown).
- Fixed false counter refutations (`1 → 0`) caused by `#hasMainPlayerVisibleAdLabel()` checking `data-ta-cosmetic-hidden === '1'` instead of `CosmeticAdFilter`'s `ta-cosmetic-*` tokens — genuinely visible unblocked ad labels still refute honestly.
- Deduplicated overlapping stitched-ad keys across brief live flickers (`lastClearedAdBreak`, `15 s` window) to avoid double-incrementing processed counts.

### 🐛 Bug Fixes
- Fixed Picture-by-Picture Scenario A stalling in `recovering-main` / `recovery-timeout` while verified Stage-2N clean handoffs were already advancing smoothly at 60 fps (`primaryAdActive` vs `mainInActiveCleanHandoff`, cosmetically hidden overlay filtering, and preventing premature `#bindContextToPrimaryPlayer()` re-entry before Stage-2N).
- Fixed `#hasMainPlayerVisibleAdLabel()` ignoring `ta-cosmetic-*` markers and CSS-hidden labels.
- Fixed stale post-ad recovery timers racing with re-entered `primaryAdActive` states.
- Fixed false `repeated-recovery-failure` signals on `stability-monitoring` / `skipped-paused` transitions.
- Fixed Safe Mode exit deadlock when retry budgets were exhausted before clean media returned.
- Fixed ad-break `stall-guard` passing hardcoded `timelineCompatible: true` over unresolved disjoint gaps.
- Fixed multi-tab race loss, compaction recounts, and stats-log false-positive `[REDACTED]` keys.
- Fixed Node event-loop handle leak on `BroadcastChannel` and duplicate startup conflicts with beta separation.

### 🔒 Privacy & Security
- Zero telemetry, zero automatic uploads, and Copy/Paste-only manual debug logging.
- Enhanced redaction for tokens, signatures, cookies, API keys, tracking IDs (`did`/`uid`/`aid`/`sid`/`tcor`/`pid`), IPv4/IPv6, local user paths, extension IDs, and email addresses.
- Browser security boundaries (CSP, CORS, XrayWrapper isolation) preserved untouched.

### 🌐 Browser Compatibility
- Automated & fixture-validated on **Chrome/159**, **Edge/159**, and **Firefox/162** (including Firefox Xray-safe inline Worker support).
- Brave compatible via Chromium path (final `v2.1.0` live check pending).
- Mobile tablet validation (**Quetta**) remains open.

### 🧪 Testing & Validation
- **Syntax checks:** `22/22 PASS` (`npm run check`).
- **Automated root unit/integration suite:** `403/403 PASS` (`npm test`).
- **Backend security/unit suite:** `10/10 PASS` (`npm run test:backend`).
- **Separate real headless browser E2E suites (Chrome/159, Edge/159, Firefox/162):**
  - Autonomous 10-step Safe Mode & Recovery E2E: `PASS` in all 3 browsers (`smEnter=true`, `smExit=true`, `adInSm=true`, `kick=false`, `122.241–122.269 s`, `3666–3669` frames, `0–4` drops).
  - Controlled `ADR-020` 120s handoff validation: `PASS` in all 3 browsers (`0/0` transition drops, `Δ=0.000 pp` steady-state delta, `120.242–120.629 s`).
  - Cosmetic & Userscript checks: `22/22` + `14/14 PASS` in all 3 browsers.
  - Multi-tab persistence (verified on prior `aa4b4ba9945c24cf` build before final Safe Mode patch; `24/24 PASS` incl. restart `206 === 206`).

### ⚠️ Known Limitations
- 10 external live release blockers remain open pending final real-world Twitch ad verification (`P05-23`, `07.06.2`, `07.06.3`, `07.06.4-live`, `P07-TABLET-QUETTA`, `P07-NATIVE-FULLSCREEN`, `P07-PBP-SCENARIO-A-LIVE`, `P07-LIVE-ELIASN97-TIMELINE`, `P07-LIVE-ELIASN97-OVERLAYS`, `P07-LIVE-ELIASN97-COUNTER`).
- Live field validation inside installed **Tampermonkey** and **Violentmonkey** extensions (`GM_addValueChangeListener`) remains pending.
- Simultaneous dual-tab close in `< 1 ms` without transactional `IndexedDB` retains a theoretical race window.
- QualityLock restoration after Safe Mode exit is verified in unit tests (`7/7 PASS`), not yet in a multi-rendition live downgrade browser fixture.
- Historical ~28.5 s delayed auto-pause did not recur recently; its original root cause remains unproven.
- No 100% ad-free guarantee: Twitch changes ad delivery frequently, and HLS GAP fallback may pause playback when all profiles serve ads.

---

## [2.1.0-beta.1] – 2026-12-22 *(Public Diagnostic Pre-Release)*

> **Experimental diagnostic build.** Regular stable version `v2.0.2` remained unchanged. This beta used a separate `@name`, `@namespace`, and dedicated `beta` update channel so regular users were never auto-migrated.

### Added
- Separate public diagnostic beta channel (`Twitch Adblock (Beta - Diagnostics)`), Liquid Glass UI 2.0 foundation, duplicate-instance startup guard, passive pause attribution diagnostics, enhanced privacy redaction, multi-player/MediaContext isolation, honest status indicators, stream continuity hardening, expanded manual pause protection, and legacy `mute-keep` migration.

### Known Issues (Superseded / Addressed in `v2.1.0` RC)
- Pre-roll/mid-roll leaks, side-player ads, overlays, delayed pauses, buffering, Firefox live consent blockers, and mobile/Quetta field validation tracked into `v2.1.0`.

---

## [2.0.2] – Previous Stable Release
- Firefox Worker compatibility fix and strict zero-live fallback hardening.
- Currently published public stable release (`main` branch).

## [2.0.1]
- Tablet and mobile Liquid Glass viewport layout fixes.

## [2.0.0]
- Clear Liquid Glass UI and three-stage adblock pipeline.
