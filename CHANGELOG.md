# Changelog

All notable public changes to **PlugPlayStudio – Twitch Adblock** are documented in this file.

## [2.1.0-beta.1] – 2026-12-22 *(Public Diagnostic Pre-Release)*

> **Experimental diagnostic build.** Regular stable version `v2.0.2` remains unchanged. This beta uses a separate `@name`, `@namespace`, and dedicated `beta` update channel so regular users are never auto-migrated.

### Added
- **Separate Public Diagnostic Beta Channel:** Installed as `Twitch Adblock (Beta - Diagnostics)` with isolated namespace (`https://github.com/PlugPlayStudio/twitch-adblock/beta`) and permanent update URLs pointing to the `beta` branch (`twitch-adblock-beta.{meta,user}.js`).
- **Liquid Glass UI 2.0 & Personalization (Design-Freeze):** Redesigned Shadow DOM Control Center with HEX/RGB/preset accent color personalization, live preview, Performance Mode, Reduced Motion, responsive layout, and theater-mode compatibility.
- **Duplicate-Instance Startup Guard:** Beta detects an already active instance (e.g., `v2.0.2`) and aborts initialization to prevent double execution when started second.
- **Passive Pause Attribution Diagnostics:** Behavior-neutral `HTMLMediaElement.prototype.pause()` / `MediaSession` attribution inside the existing manual Copy/Paste debug log (`callerAttribution` with redacted stack traces) to investigate delayed post-ad pauses.
- **Enhanced Privacy Redaction:** Scrubs IPv4, IPv6, local user file paths (`C:\Users\...`, `/Users/...`, `/home/...`), browser extension IDs (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`), and email addresses in addition to tokens, cookies, headers, tracking IDs, and signed URLs. No automatic telemetry.
- **Multi-Player & MediaContext Isolation:** Separate tracking of main and side (`pbp-side`) players, workers, clean candidates, and recovery timers.
- **Honest Status Indicators:** Prevents reporting `Idle` / `Live Playlist Restored` while ad playback remains active in a main or side player (`Ad Slot Gap`, `Side-Player Ad Active`).
- **Stream Continuity Hardening:** Improved `#EXT-X-MAP` equivalence for tokenized `*.ttvnw.net` init segments, same-codec refresh pre-roll fallback with quality restoration, context-scoped reacquire cooldowns, and LL-HLS 16-segment ad-phase GAP fallback handling.
- **Expanded Manual Pause Protection:** Preserves pauses from global media keys, `navigator.mediaSession`, Picture-in-Picture, fullscreen, theater mode, background tabs, and unknown pause origins (`unknown-preserved`).
- **Legacy Config Migration:** Automatically migrates persisted `mute-keep` settings to `stream-continuity` without altering audio/mute state.

### Known Issues (Open in Diagnostic Beta)
- Pre-roll and mid-roll ads (including after page refresh) can still slip through in live Twitch sessions.
- Commercial Break windows, side-player ads (both variants: stream pushed to side player or ad running inside side player), and overlays may still occur.
- Delayed automatic pauses (~28.5 s after ad break end) and repeated auto-pauses remain under live investigation — please share redacted Copy/Paste debug logs via the beta issue form.
- Buffering interruptions during ad breaks or quality restoration remain possible.
- Automated Firefox live tests were blocked by consent prompts; native `requestFullscreen()` was not automated in headless browsers.
- Mobile browsers (including Quetta) require community field reports in this beta.
- **Startup-order limitation with `v2.0.2`:** Already-released `v2.0.2` has no conflict guard of its own. Always **disable `v2.0.2`** before enabling `2.1.0-beta.1`.

---

## [2.0.2] – Previous Stable Release
- Firefox Worker compatibility fix and strict zero-live fallback hardening.
- Remains the supported public stable release (`main` branch).

## [2.0.1]
- Tablet and mobile Liquid Glass viewport layout fixes.

## [2.0.0]
- Clear Liquid Glass UI and three-stage adblock pipeline.
