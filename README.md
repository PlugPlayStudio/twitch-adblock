<div align="center">

<h1>🛡️ PlugPlayStudio – Twitch Adblock</h1>

<p><strong>1-click Twitch adblock userscript for Tampermonkey &amp; Violentmonkey — no server required.</strong></p>

<p>
  <a href="https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.1"><img src="https://img.shields.io/badge/release-v2.1.1-0a84ff?style=for-the-badge" alt="Release v2.1.1" /></a>
  <a href="https://github.com/PlugPlayStudio/twitch-adblock/raw/main/userscript/twitch-adblock.user.js"><img src="https://img.shields.io/badge/stable-v2.1.1-2ea44f?style=for-the-badge" alt="Stable v2.1.1" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6e7681?style=for-the-badge" alt="License MIT" /></a>
  <img src="https://img.shields.io/badge/browsers-Chrome%20%7C%20Edge%20%7C%20Firefox%20%7C%20Brave-8957e5?style=for-the-badge" alt="Browsers" />
  <img src="https://img.shields.io/badge/core%20tests-416%2F416%20PASS-2ea44f?style=for-the-badge" alt="Core Tests 416/416 PASS" />
</p>

<p>
  🇬🇧 <strong>English</strong> &nbsp;|&nbsp; 🇩🇪 <a href="README.de.md">Deutsch</a> &nbsp;|&nbsp;
  <a href="CHANGELOG.md">Changelog</a> &nbsp;|&nbsp;
  <a href="docs/release/RELEASE_NOTES_v2.1.1.md">v2.1.1 Release Notes</a> &nbsp;|&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;|&nbsp;
  <a href="https://buymeacoffee.com/giginotv">☕ Support</a>
</p>

</div>

---

**PlugPlayStudio – Twitch Adblock** blocks Twitch pre-roll and mid-roll ads locally in your browser using a three-stage manifest pipeline, timeline-checked clean-source handoffs, context-isolated playback recovery, and a translucent **Liquid Glass 2.0** Shadow DOM control panel. No external server, account, or telemetry is required.

---

## 🚀 Quick Install

1. Install **[Violentmonkey](https://violentmonkey.github.io/)** *(recommended — lightweight and open source)* or **[Tampermonkey](https://www.tampermonkey.net/)** in **Chrome**, **Edge**, **Firefox**, or **Brave**.
2. **Chrome, Edge & Brave:** Open `chrome://extensions` (or `edge://extensions`), click **Details** on your userscript manager, and enable **Allow User Scripts** (or **Developer mode**).
3. Choose **one** channel below *(never run Stable and Beta simultaneously)*:

| Channel | Version | Install Link | Status |
| :--- | :--- | :--- | :--- |
| **Stable (`main`)** | `v2.1.1` (`aaf01136fe924b12`) | [Install Stable (`twitch-adblock.user.js`)](https://github.com/PlugPlayStudio/twitch-adblock/raw/main/userscript/twitch-adblock.user.js) | Current public stable release |
| **Previous Stable** | `v2.1.0` | [GitHub Tag `v2.1.0`](https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.0) | Rollback target (`v2.0.2` also kept) |
| **Diagnostic Beta (`beta`)** | `v2.1.0-beta.1` | [Install Beta (`twitch-adblock-beta.user.js`)](https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js) | Separate experimental diagnostic channel |

4. Open any live stream on `https://www.twitch.tv/` and click the floating **Adblock** pill.

> **Upgrade Note:** Before enabling `v2.1.0` (or `v2.1.0-beta.1`), disable or uninstall any older copy (`v2.0.2` or Beta) so only a single userscript instance runs.

---

## ✨ What's New in v2.1.0

- **🎨 Liquid Glass UI 2.0 & Personalization** — Redesigned Shadow DOM control center with HEX/RGB/preset accent colors, live preview, Performance Mode, Reduced Motion, and responsive layout.
- **🛡️ Stronger Pre-Roll & Mid-Roll Handling** — Context-isolated clean-candidate acquisition, improved `#EXT-X-MAP` / PTS / fMP4 timeline checks, adaptive wait budgets, and fewer avoidable HLS GAP fallbacks.
- **📺 Picture-by-Picture & Ad Overlay Fixes** — Scenario A/B/C/D handling prevents premature side-player closure or `recovery-timeout` during verified clean handoffs; targeted cosmetic filtering hides ad labels, countdowns, and click-through layers while keeping player controls and chat safe.
- **📊 Persistent Ad Counter & Multi-Tab Sync** — Conflict-free CRDT v2 stats store separating lifetime total and per-tab session counts, with real-time sync via `GM_addValueChangeListener`, `BroadcastChannel`, `storage` events, and `navigator.locks`.
- **🔄 Autonomous Recovery & Playback Watchdog** — Bounded stall/freeze handling, disjoint MSE buffer resync, expanded manual-pause protection, and a passive recovery observer that prevents wedged states after exhausted budgets.
- **🛟 Automatic Safe Mode** — Automatically activates on repeated verified faults (never on healthy playback or user pauses), keeps ad blocking active throughout, surfaces status in the UI, and exits automatically after sustained verified progress.
- **🎯 QualityLock Improvements** — Preserves background/preferred quality and safely defers speculative quality restores during Safe Mode or active ad breaks.
- **⚡ Performance & Memory Bounds** — Skips pure chat-message DOM mutations during cosmetic filtering and bounds all event maps, caches, worker records, and log buffers.

---

## 📸 Screenshots

> Screenshots for the finalized **Liquid Glass 2.0** interface are not yet committed to the public repository root (`docs/` / `assets/`). After final release publication, desktop and theater-mode screenshots can be added here alongside the `v2.1.0` GitHub Release.

---

## 🛡️ Ad Blocking

Twitch Adblock uses a three-stage pipeline executed locally at `@run-at document-start` across `fetch`, `XMLHttpRequest`, and `Web Worker`:

| Stage | Mechanism | Purpose |
| :--- | :--- | :--- |
| **Stage 1** | Optional self-hosted manifest proxy (`backend/`) | Fetches clean `.m3u8` master manifests when explicitly enabled; silently falls back on timeout (`> 2500 ms`) or error. |
| **Stage 2** | Local multi-profile waterfall (`embed`, `popout`, `autoplay`, `picture-by-picture`, `android`) | Acquires ad-free candidate playlists with sequence alignment, timeline compatibility checks, and profile cooldowns. |
| **Stage 3** | Strict segment filtering & sequence-aligned HLS GAP fallback | Strips ad segments, `#EXT-X-DATERANGE` / `#EXT-X-SCTE35-OUT` metadata, and blocks `edge.ads.twitch.tv` tracking without exposing unblocked ads as fake successes. |

- **Cosmetic & Click-Through Protection:** Hides verified ad/commercial-break overlays, countdowns, and advertiser CTAs (`Weitere Informationen`, `Learn More`, `More Information`, `Visit Advertiser`) while protecting player controls, chat, dialogs, subscriptions, and extension UI.

---

## ⚡ Playback & Performance

- **Adaptive Wait Budgets:** Balances clean-source acquisition against measured video buffer ahead to reduce avoidable buffering and GAP fallbacks.
- **Chat Mutation Skip:** Pure Twitch chat-message subtrees (`chat-scroller`, `chat-scrollable-area__message-container`, `[role="log"]`) are skipped during cosmetic scans while keeping chat promos and player overlays active.
- **Bounded Memory & Timers:** Event caches, worker registries, log buffers (`max 2000 entries` / `4 MB`), and multi-tab stats (`<= 200` event keys per metric, `<= 64` tab counters) are strictly bounded with clean `destroy()` teardown.
- **No Background Polling:** Stats sync and UI updates are event-driven.

---

## 🔄 Automatic Recovery

- **Freeze & Empty-Buffer Handling:** Detects stalled playback, readyState-2/black-screen stalls, and depleted video buffers using real `currentTime` and native decoded frame progress.
- **Disjoint MSE Resync:** Recovers safely from extreme timeline gaps without arbitrary timestamp jumps or unsafe segment splicing.
- **Picture-by-Picture Reconciliation:** Tracks main and side (`pbp-side`) players independently; keeps the side player alive until sustained main-player progress is proven (`>= 3.0 s` / `>= 3` samples / `>= 1.5 s` advance), then restores the normal layout with a 30 s post-restore watchdog.
- **Manual Pause Protection:** Preserves intentional pauses from player controls, keyboard, media keys, `MediaSession`, Picture-in-Picture, fullscreen, theater mode, background tabs, and unknown pause origins (`unknown-preserved`).
- **Passive Budget-Exhaustion Observer:** Even when retry attempts are exhausted, a passive read-only monitor watches for returning healthy playback so Safe Mode can exit automatically without competing `play()`/`seek()` calls.

---

## 🛟 Automatic Safe Mode

- **Automatic Activation:** Triggers only on verified recurring faults (e.g., repeated recovery timeouts, recurring decoder stalls, unresolved timeline mismatches, repeated unattributed auto-pauses, or recovery conflicts) — **never** on healthy playback, short buffering, or manual pauses.
- **Ad Blocking Stays Enabled:** Safe Mode **never** disables ad blocking or authorizes ad passthrough; unverified ad slots remain sequence-aligned via HLS GAP fallback.
- **Automatic Exit with Hysteresis:** Exits automatically only after the minimum dwell window, consecutive healthy checks, valid player state, and compatible timeline are sustained.
- **Clear UI & Log Visibility:** Displays `Safe Mode Active · <reason>` in the control panel's Watchdog slot and logs cause, activation, recovery outcome, and exit in the Copy/Paste debug report.

---

## 🎯 QualityLock

- Preserves your **Preferred Quality** (`Source`, `1080p60`, `720p60`, `480p30`, `160p30`, or `auto`) and keeps background quality locking active when switching tabs.
- Restores original stream quality after ad breaks or Safe Mode exits when available.
- Respects manual quality overrides, channel switches, player replacements, user pauses, and network errors without triggering speculative downgrades during Safe Mode.

---

## 📊 Ad Statistics

- **Persistent Lifetime Total & Session Counter:** Displays confirmed blocked ad breaks in the floating pill and separates lifetime total (`total`) from per-tab session count (`· X sess.`) with a hover breakdown (`Detected`, `Unconfirmed`, `Failed`).
- **Honest Counting:** Counts only confirmed suppressed breaks — never mere detections, tracking requests, duplicate refreshes, quartile markers, or failed/safe-fallback breaks. Cosmetically hidden labels (`data-ta-cosmetic-hidden="ta-cosmetic-*"`) no longer cause false refutations, while genuinely visible unblocked ad labels still refute honestly.
- **Multi-Tab & Reload Safe:** Uses CRDT v2 state (`baseCounts`, LWW-Element-Set event keys, refute tombstones, per-tab G-Counters, `resetGeneration`) synchronized across tabs via `GM_addValueChangeListener`, `BroadcastChannel`, `storage` events, and `navigator.locks`. Manual resets propagate cleanly across tabs.

---

## 🎨 Personalization

- **Liquid Glass 2.0 Shadow DOM UI** isolated inside `#twitch-adblock-ui-host` with native fullscreen and theater-mode compatibility.
- **Accent Color Picker:** HEX/RGB input, curated presets, live preview, and persistence.
- **Performance Mode & Reduced Motion:** Lighter glass rendering and reduced animations when preferred.
- **Draggable Floating Pill:** Persists position automatically across reloads.

---

## 🌐 Browser Compatibility

| Browser / Platform | Status | Notes |
| :--- | :--- | :--- |
| **Google Chrome** (Desktop) | ✅ Automated & Fixture Validated | Tested on Chrome/159 (`ADR-020` 120s, autonomous Safe Mode E2E, Multi-Tab `24/24`, Cosmetic `22/22`, Userscript `14/14`). |
| **Microsoft Edge** (Desktop) | ✅ Automated & Fixture Validated | Tested on Edge/159 (`ADR-020` 120s, autonomous Safe Mode E2E, Multi-Tab `24/24`, Cosmetic `22/22`, Userscript `14/14`). |
| **Mozilla Firefox** (Desktop) | ✅ Automated & Fixture Validated | Tested on Firefox/162 (`ADR-020` 120s, autonomous Safe Mode E2E, Multi-Tab `24/24`, Cosmetic `22/22`, Userscript `14/14`). Firefox Xray-safe inline Worker wrapping supported. |
| **Brave** (Desktop) | 🟡 Community / Prior Live Reports | Chromium-compatible; enable **Allow User Scripts** in `brave://extensions`. Final `v2.1.0` live check pending. |
| **Android / Quetta Tablet** | ⏳ Pending Field Validation | Physical tablet validation (`Quetta`) is still open; **Violentmonkey** recommended. |
| **iOS Safari** | 📅 Planned / Limited | Native iOS `<video>` fullscreen cannot render HTML overlays. |
| **Native Twitch Apps / Smart TVs** | ❌ Not Supported | Browser userscript only. |

---

## 📦 Installation & Updates

### Standard Userscript Installation & Auto-Updates
1. Disable or remove any older `Twitch Adblock` installation (`v2.0.2` or `v2.1.0-beta.1`).
2. Install the script in **Violentmonkey** or **Tampermonkey**.
3. **Automatic Updates (`v2.1.0+`):** Stable uses `@updateURL` → `main/userscript/twitch-adblock.meta.js` and `@downloadURL` → `main/userscript/twitch-adblock.user.js`. The Beta channel (`beta`) stays completely isolated (`twitch-adblock-beta.{meta,user}.js`, separate namespace).
4. **Rollback to `v2.0.2`:** Disable or uninstall `v2.1.0` and reinstall `v2.0.2` from the `v2.0.2` GitHub release tag.

### Optional Self-Hosted Manifest Proxy (`/backend`)
Requires **Node.js `>= 20.0.0`**. Only `.m3u8` manifests are proxied; video segments stream directly from Twitch CDN.

```bash
cd backend
npm install
cp .env.example .env   # PowerShell: Copy-Item .env.example .env
npm run check
npm start              # or: pm2 start ecosystem.config.js
```

Place behind an HTTPS reverse proxy (e.g., Caddy or Nginx + Certbot) and configure `https://your-domain.example` (+ optional `X-Api-Key`) inside the **Manifest Proxy** section of the control panel. Endpoints: `GET /health`, `GET /health/details` (API-key protected), `GET /playlist/:channel.m3u8`.

### Build From Source

```bash
npm install
npm run check
npm run build
# Output: userscript/twitch-adblock.user.js + userscript/twitch-adblock.meta.js
```

---

## ⚙️ Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| **Enabled** | `true` | Master toggle for ad blocking and UI filtering. |
| **Strict Segment Filter** | `true` | Strips unswapped ad segments, ad metadata, and tracking requests. |
| **No-Backup Fallback** | `stream-continuity` | Controls behavior when clean backups are temporarily unavailable. |
| **Background Quality Forcelock** | `true` | Prevents background tab quality drops. |
| **Preferred Quality** | `chunked` (Source) | Target resolution restored after ad breaks (`Source`, `1080p60`, `720p60`, `480p30`, `160p30`, `auto`). |
| **Allow 2K / HEVC / AV1** | `true` | Disable to force H.264 if a device hits MediaSource decode errors. |
| **Use Manifest Proxy** | `false` | Optional Stage 1 self-hosted proxy backend. |
| **Accent Color / Performance / Reduced Motion** | Default glass | Personalizes the Liquid Glass 2.0 interface. |
| **Debug Logging** | `false` | Enables redacted diagnostic logs for manual Copy/Paste bug reports. |

---

## 🔧 Troubleshooting

- **Script does not appear on Twitch:** Ensure **Allow User Scripts** / **Developer mode** is enabled for Violentmonkey or Tampermonkey, and confirm only one copy of Twitch Adblock is enabled.
- **Buffering during heavy ad waves:** When all Twitch backup profiles carry ads simultaneously without a proxy, strict sequence-aligned HLS GAP fallback pauses ad slots until clean media returns.
- **Black screen or codec error (`#4000`) on 2K/HEVC streams:** Disable **Allow 2K / HEVC / AV1** to force H.264.
- **Ad counter stays at `0`:** The counter increments only after **confirmed** suppression with advancing clean playback (never on detection alone or tracking requests).
- **Safe Mode stays visible:** Wait briefly for clean live playback to stabilize; Safe Mode clears automatically once verified progress holds past its dwell window.
- **Duplicate side player stays open:** Enable **Debug Logging**, copy the logs right after it occurs, and open a bug report.

---

## 🔒 Privacy

- **Zero Telemetry:** No analytics, tracking beacons, or automatic log uploads.
- **Local-First:** Runs entirely in your browser unless you explicitly enable a self-hosted proxy.
- **Copy/Paste Diagnostics Only:** Debug logs are stored in a bounded local ring buffer and exported only when you click **Copy Debug Logs**.
- **Built-In Redaction:** Heuristic scrubbing removes tokens, signatures, cookies, API keys, tracking IDs (`did`/`uid`/`aid`/`sid`/`tcor`/`pid`), IPv4/IPv6 addresses, local file paths, extension IDs, and email addresses. Always review logs briefly before posting publicly.
- **Permissions:** `@grant GM_getValue`, `GM_setValue`, `GM_addValueChangeListener`, `GM_removeValueChangeListener`, `GM_xmlhttpRequest`, `@connect *` (needed only so optional user-configured proxy URLs work). See [SECURITY.md](SECURITY.md).

---

## 🐛 Report a Bug

Open a **[GitHub Issue](https://github.com/PlugPlayStudio/twitch-adblock/issues)**:

- For `v2.1.1`: use **[Bug Report (v2.1.1)](.github/ISSUE_TEMPLATE/bug-report.yml)**
- For `v2.1.0-beta.1`: use **[Diagnostic Beta Bug Report](.github/ISSUE_TEMPLATE/beta-bug-report.yml)**
- For security vulnerabilities: report privately via **[GitHub Security Advisories](https://github.com/PlugPlayStudio/twitch-adblock/security/advisories/new)**

Please include:
- Browser & browser version
- Operating system or device
- Userscript manager & version
- Twitch Adblock version (`2.1.1`) & Build ID (`aaf01136fe924b12`)
- Affected Twitch channel
- Description of the problem & steps to reproduce
- Screenshot (if possible)
- Redacted debug logs via **Copy Debug Logs**

> **Tip:** Enable **Debug Logging** before reproducing the issue, copy the logs **immediately after** the error occurs (before reloading or switching channels), and check them for sensitive info before posting publicly. Zero automatic telemetry or uploads.

---

## ⚠️ Known Limitations

- **No 100% Guarantee:** Twitch frequently changes SSAI ad delivery and player behavior; ads or playback interruptions can still occur.
- **10 Open External Live Blockers:** Final live field verification on real Twitch ad opportunities remains open before formal public release approval (`P05-23`, `07.06.2`, `07.06.3`, `07.06.4-live`, `P07-TABLET-QUETTA`, `P07-NATIVE-FULLSCREEN`, `P07-PBP-SCENARIO-A-LIVE`, `P07-LIVE-ELIASN97-TIMELINE`, `P07-LIVE-ELIASN97-OVERLAYS`, `P07-LIVE-ELIASN97-COUNTER`).
- **Real Extension Field Tests:** `GM_addValueChangeListener` cross-tab sync is verified with simulated adapters and native browser multi-tab tests; field checks inside installed Tampermonkey and Violentmonkey extensions remain pending.
- **Simultaneous Dual-Tab Close:** Without transactional `IndexedDB`, a sub-millisecond race window remains if two tabs write simultaneously and both close immediately before reconciliation runs.
- **QualityLock in Single-Rendition Fixture:** Verified in unit tests; multi-rendition live downgrade → Safe Mode exit → restore remains part of final live validation.
- **Historical ~28.5 s Auto-Pause:** Did not recur in recent validation runs, but its original root cause remains unproven.

---

## 📋 Changelog

See the full public release history in **[CHANGELOG.md](CHANGELOG.md)** and the detailed candidate notes in **[docs/release/RELEASE_NOTES_v2.1.0.md](docs/release/RELEASE_NOTES_v2.1.0.md)**.

---

## 🗺️ Roadmap

- **Current (`v2.1.0`):** Published stable release (`79ad9c0f39927dc1`) with remaining documented live field checks.
- **Next (`v2.1.1+` — Maintenance & Optimization):** Ongoing Twitch ad-delivery adaptations, community bug fixes, mobile/Quetta refinements, and optional performance optimizations.

---

## 🤝 Contributing

Bug reports with redacted Copy/Paste debug logs, reproducible steps, and focused pull requests against clean production modules (`src/`, `backend/src/`) are welcome. Please do not commit secrets, personal logs, or manually edit generated userscript bundles (`userscript/*.user.js` are built via `npm run build`).

---

## ☕ Support

If Twitch Adblock helps your viewing experience, you can support ongoing development on **[Buy Me a Coffee](https://buymeacoffee.com/giginotv)**.

---

## 🙏 Credits & Acknowledgments

Backup stream profile concepts and HLS playlist handling inspired by [TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions) (`vaft`).

## 📄 License

[MIT](LICENSE) © 2026 PlugPlayStudio
