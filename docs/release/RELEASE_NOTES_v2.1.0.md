# 🚀 Twitch Adblock v2.1.0 – Stable (Major Stability & Playback Update)

> **Official Stable Release:** **`v2.1.0`** (Build `79ad9c0f39927dc1`) on `main`. Previous stable **`v2.0.2`** remains available as a rollback tag, and the separate **`beta`** branch (`v2.1.0-beta.1`) stays untouched. Remaining open live field checks are documented transparently below.

---

## 📦 Release Artifact & Checksums

| Field | Value |
| :--- | :--- |
| **Product** | PlugPlayStudio – Twitch Adblock |
| **Version** | `v2.1.0` |
| **Build ID** | `79ad9c0f39927dc1` |
| **File** | `twitch-adblock.user.js` |
| **Size** | `857765` bytes |
| **SHA-256** | `4FAF6C3750A8A6CD3ECA91FD0D1303C63C027E0FC2181B782259BCD61AFB1DE0` |
| **Metadata File** | `twitch-adblock.meta.js` (`885` bytes, SHA-256 `F7334430DECC581657ADADA0BFFFB22F5A50AD95F9C4D34AF930E3C477B19E0F`) |
| **Update URL** | `https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.meta.js` |
| **Download URL** | `https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.user.js` |

---

## ✨ Highlights vs. `v2.0.2`

### 🎨 Redesigned UI & Personalization
- **Liquid Glass 2.0** Shadow DOM control center (`#twitch-adblock-ui-host`) with clean typography, subtle depth, native fullscreen and theater-mode support, and `PlugPlayStudio · Buy Me a Coffee` branding.
- **Accent Color Picker** with HEX/RGB inputs, presets, live preview, plus **Performance Mode** and **Reduced Motion**.
- **Honest Status Indicators:** `Live · No Ads Detected`, `Ad Detected`, `Blocking Ad`, `Ad Blocked`, `Blocking Unconfirmed`, `Recovering Playback`, `Recovery Timed Out`, `Ad Slot Gap Active`, `Side-Player Ad Active`, `Ad Blocking Failed`, and a dedicated Watchdog/Safe Mode slot (`Safe Mode Active · <reason>`).

### 🛡️ Ad Blocking, Overlays & Picture-by-Picture
- Improved **Pre-Roll** and **Mid-Roll** clean-candidate acquisition across backup profiles with timeline compatibility verification (`#EXT-X-MAP`, binary fMP4/MPEG-TS PTS checks where available).
- **Picture-by-Picture (Scenario A/B/C/D) Fixes:** Prevents `recovery-timeout` while verified Stage-2N clean handoffs are already advancing smoothly in the main player, keeps side players alive until real main progress is proven (`>= 3.0 s` / `>= 3` samples / `>= 1.5 s`), and guards layout restoration with a 30 s watchdog.
- **Overlay & Click-Through Protection:** Hides ad labels, countdowns, commercial-break overlays, and advertiser CTA layers (`Weitere Informationen`, `Learn More`, `More Information`, `Visit Advertiser`) while preserving player controls, chat, dialogs, and subscriptions.

### 📊 Persistent Ad Counter & Multi-Tab Synchronization
- Conflict-free **CRDT v2** statistics store separating **lifetime total** (`adBreaksSuppressedCount`) from **per-tab session count** (`sessionAdsBlockedCount`) with hover breakdown (`Detected`, `Unconfirmed`, `Failed`).
- Synchronizes across tabs via `GM_addValueChangeListener`, `BroadcastChannel`, `storage` events, and `navigator.locks` with bounded compaction (`<= 200` keys per metric, `<= 64` tab counters) and cross-tab manual reset propagation.
- Fixed false counter refutations (`1 → 0`) caused by `data-ta-cosmetic-hidden === '1'` vs. `ta-cosmetic-*` tokens, and prevented duplicate processed counts across brief live flickers.

### 🔄 Buffering, Black-Screen Prevention & Autonomous Recovery
- Adaptive wait budgets, reduced avoidable HLS GAP fallbacks (`0/6 → 5/6` clean handoffs and `7 → 2` GAPs in controlled Chrome benchmarks), and disjoint MSE timeline gap resync.
- Expanded **manual pause protection** (player UI, keyboard, media keys, `MediaSession`, PiP, fullscreen, theater mode, background tabs, and `unknown-preserved` pauses).
- Fixed false `repeated-recovery-failure` signals on `stability-monitoring` / `skipped-paused` transitions, added a **passive read-only stability monitor** when retry budgets are exhausted, and enforced timeline/player validity checks in the ad-break `stall-guard`.
- **Long-Term Stability:** Strictly bounded caches, registries, worker lifecycles, and event-driven UI updates (pure chat-message DOM mutations skipped during cosmetic filtering).

### 🛟 Playback Watchdog & Automatic Safe Mode
- Activates automatically only on repeated verified faults — **never** on healthy playback, short buffering, or manual pauses.
- **Ad blocking stays active throughout Safe Mode** (never authorizes ad passthrough).
- Exits automatically after sustained verified progress with anti-flapping hysteresis, surfaces status clearly in the UI, and logs entry, cause, recovery outcome, and exit in the manual Copy/Paste debug report.

### 🎯 QualityLock
- Context-isolated quality lock and post-ad / post-Safe-Mode restoration across `auto`, `source`, `1080p60`, `720p60`, `480p`, manual overrides, channel switches, player replacements, user pauses, and network errors.

### 🔒 Privacy & Debug Logging
- **Zero telemetry and zero automatic uploads.** Runs locally unless you explicitly enable an optional self-hosted manifest proxy.
- Manual Copy/Paste debug logging with heuristic redaction for tokens, signatures, cookies, API keys, tracking IDs, IPv4/IPv6, local user paths, extension IDs, and email addresses. Always review logs briefly before posting publicly.

---

## 🧪 Verification Summary (`79ad9c0f39927dc1`)

Automated unit/integration tests and separate real headless browser tests are listed distinctly below:

- **Syntax checks (`npm run check`):** `22/22 PASS`
- **Automated core/root tests (`npm test`):** `403/403 PASS` *(Node.js unit & integration suite, incl. stress test & QualityLock matrix)*
- **Backend tests (`npm run test:backend`):** `10/10 PASS`
- **Separate real headless browser E2E suites:**
  - **Autonomous 10-step Safe Mode & Recovery E2E:**
    - Chrome/159.0.8154.113: **`PASS`** (`smEnter=true`, `smExit=true`, `adInSm=true`, `kick=false`, `122.241 s`, `3666` frames, `0` drops)
    - Edge/159.0.4402.72: **`PASS`** (`smEnter=true`, `smExit=true`, `adInSm=true`, `kick=false`, `122.269 s`, `3669` frames, `4` drops / `0.109 %`)
    - Firefox/162.0.2: **`PASS`** (`smEnter=true`, `smExit=true`, `adInSm=true`, `kick=false`, `122.267 s`, `3669` frames, `0` drops)
  - **Controlled `ADR-020` 120s Handoff Validation:**
    - Chrome/159: **`PASS`** (`120.629 s`, `3618` native frames, `0/0` transition drops, `Δ=0.000 pp`)
    - Edge/159: **`PASS`** (`120.625 s`, `3617` native frames, `0/0` transition drops, `Δ=0.000 pp`)
    - Firefox/162: **`PASS`** (`120.242 s`, `3608` native frames, `0/0` transition drops, `Δ=0.000 pp`)
  - **Cosmetic & Userscript Browser Checks:** Chrome/159, Edge/159, Firefox/162 — **`22/22` Cosmetic + `14/14` Userscript `PASS`**
  - **Multi-Tab Persistence Browser Test *(prior build `aa4b4ba9945c24cf`)*:** Chrome/159, Edge/159, Firefox/162 — **`24/24 PASS`** *(incl. browser restart `206 === 206`)*
  - **Buffering / GAP Benchmark *(prior build `aa4b4ba9945c24cf`)*:** `clean=5/6`, `gaps=2`, `firstFrame=43 ms`, `heap=5.5 MB` (vs. `0/6`, `gaps=7` baseline)
  - **Metadata-Only Delta Proof:** Adding `@updateURL` / `@downloadURL` left the entire bundled JavaScript body after `// ==/UserScript==` **byte-for-byte identical** (`856872` chars) to `79ad9c0f39927dc1` (`89534ACA…`).
- **Completion Gate (`npm run completion:check`):** `Technical Integrity` / `Current Build Evidence` reflect the metadata-header hash change; see release notes & development tracker for exact build binding (`10` open external live blockers keep `Release Approval: BLOCKED`).

---

## ⚠️ Known Limitations & Open Live Blockers

- **Twitch changes frequently:** No 100% ad-free guarantee. When all Twitch playback profiles return ads simultaneously without a proxy, honest sequence-aligned HLS GAP fallback applies.
- **10 Open External Live Release Blockers** pending final owner live verification on real Twitch ad opportunities: `P05-23`, `07.06.2`, `07.06.3`, `07.06.4-live`, `P07-TABLET-QUETTA`, `P07-NATIVE-FULLSCREEN`, `P07-PBP-SCENARIO-A-LIVE`, `P07-LIVE-ELIASN97-TIMELINE`, `P07-LIVE-ELIASN97-OVERLAYS`, `P07-LIVE-ELIASN97-COUNTER`.
- **Userscript Manager Field Tests:** `GM_addValueChangeListener` cross-tab sync is verified with simulated adapters and native browser tests; field checks inside installed Tampermonkey and Violentmonkey extensions remain pending.
- **QualityLock Multi-Rendition Restore:** Verified in unit tests (`7/7 PASS`); the single-rendition headless Safe Mode MSE fixture did not provoke an adaptive downgrade (`idle → idle`).
- **Simultaneous Dual-Tab Close:** Theoretical sub-millisecond race window without transactional `IndexedDB` if two tabs write simultaneously and both close immediately before reconciliation runs.
- **Historical ~28.5 s Auto-Pause:** Did not recur in recent runs; original root cause remains unproven.

---

## 📦 Installation, Upgrade & Rollback

1. **Disable or uninstall** any previous copy (`v2.0.2` or `v2.1.0-beta.1`) before installing `v2.1.0` — never run two versions simultaneously.
2. In **Chrome, Edge, or Brave**, enable **Allow User Scripts** (or **Developer mode**) on your userscript manager's extension details page.
3. Install **`twitch-adblock.user.js`** via **Violentmonkey** *(recommended)* or **Tampermonkey**.
4. **Channel Separation:** Stable (`main`) hosts `v2.1.0` with automatic updates (`@updateURL` / `@downloadURL`). Beta (`beta`, `v2.1.0-beta.1`) stays isolated under its own namespace (`.../beta`).
5. **Rollback to `v2.0.2`:** Disable/uninstall `v2.1.0` and reinstall `v2.0.2` from the `v2.0.2` GitHub release tag.

---

## 🐛 Reporting Issues

If you encounter a problem, enable **Debug Logging**, click **Copy Debug Logs**, review the text briefly to confirm no personal data or tokens remain, and open a **[GitHub Issue](https://github.com/PlugPlayStudio/twitch-adblock/issues)** using the `v2.1.0` bug report template. Include Build ID **`79ad9c0f39927dc1`**, OS/device, browser + version, userscript manager + version, and Twitch channel.

Thanks to everyone who tested the beta and shared logs and feedback!
