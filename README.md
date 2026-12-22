🇬🇧 English | 🇩🇪 [Deutsch](README.de.md)

# 🛡️ Twitch Adblock — by Plug&Play Studio

**1-Click Install for Tampermonkey / Violentmonkey — no server required.**

Twitch Adblock by **Plug&Play Studio** blocks pre-roll and mid-roll ads directly in the Twitch player with a genuinely translucent Apple **Liquid Glass** Shadow DOM Control Center, a draggable floating status pill, and a three-stage adblock pipeline. It works out of the box using a local multi-profile backup waterfall, strict segment filtering, and background quality forcelock, while optionally supporting a self-hosted Node.js manifest proxy (`/backend`).

---

## ⚡ 1-Click Installation (No Server Required)

1. Install **[Violentmonkey](https://violentmonkey.github.io/)** *(recommended — open source, lightweight, best performance on desktop & tablets)* or **[Tampermonkey](https://www.tampermonkey.net/)** *(recommended if you manage many scripts with update diffs)* in your browser (Chrome, Edge, Firefox, or Brave).
2. **Important for Chrome, Edge & Brave:** Open your browser's extensions page (`chrome://extensions` or `edge://extensions`), click **Details** on Violentmonkey / Tampermonkey, and enable **Allow User Scripts** (or **Developer mode** in the top right) so the script is allowed to run.
3. Install the userscript from the repository:

   - **Stable Release (`v2.0.2`, recommended for everyday use):**
     👉 **[Install Twitch Adblock Stable (`twitch-adblock.user.js`)](https://github.com/PlugPlayStudio/twitch-adblock/raw/main/userscript/twitch-adblock.user.js)**
   - **Public Diagnostic Beta (`v2.1.0-beta.1`, separate experimental channel):**
     🧪 **[Install Twitch Adblock Beta (`twitch-adblock-beta.user.js`)](https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js)**
     *Warning: **Disable `v2.0.2` first** — never run Stable and Beta simultaneously. See [Beta Release Notes](docs/beta/GITHUB_RELEASE_NOTES_v2.1.0-beta.1.md) and [Changelog](CHANGELOG.md). Regular `v2.0.2` users are **never** automatically migrated to the Beta.*

4. Open any live stream on `https://www.twitch.tv/` – done. *(If you later enable the optional Manifest Proxy, confirm the domain connection prompt in your userscript manager once with **Always allow**.)*

> 📱 **Mobile & Tablets:** On Android tablets and smartphones, **Violentmonkey** (in Firefox, Kiwi Browser, or Edge) generally delivers smoother playback and lower memory usage than Tampermonkey. Also works on `m.twitch.tv` and in **[Quetta Browser](https://www.quetta.net/)**.

---

## ✨ Features

- 🪟 **Apple Liquid Glass Control Center & Floating Pill:** Encapsulated in Shadow DOM (`#twitch-adblock-ui-host`) with translucent glass surfaces (`backdrop-filter: blur(36px) saturate(215%) brightness(1.14)`), specular rim highlights, spring-inspired iOS animations, and native fullscreen reparenting. Drag the floating **Adblock** pill anywhere on screen (position persisted automatically) to inspect live telemetry and toggle settings, while a non-blocking live toast (`Blocking Ads` / `Ad Break Finished · Stream Clean`) anchored inside the active video area reports ad breaks in real time.
- 🔄 **Three-Stage Adblock Pipeline:**
  - **Stage 1 – Optional Backend Manifest Proxy:** When **Use Manifest Proxy** is enabled, fetches clean master manifests from `GET {proxyUrl}/playlist/{channel}.m3u8` (with optional `X-Api-Key` header) and silently falls back to Stage 2 on timeout (`> 2500 ms`) or error.
  - **Stage 2 – Local Multi-Profile Waterfall:** Fast-races anonymous backup profiles (`ps4`, `android`, `pbp`, plus sequential `autoplay`, `embed`, `popout`) via GQL/Usher during ad breaks and swaps ad segments against clean live segments while keeping `#EXT-X-DISCONTINUITY` and `#EXT-X-MEDIA-SEQUENCE` intact.
  - **Stage 3 – Strict Mode (`Strict Strip` / `Mute & Keep`) & Codec Guard:** **Strict Segment Filter** runs **enabled by default**. It strips unswapped ad segments, ad `#EXT-X-DATERANGE` / `#EXT-X-SCTE35-OUT` / `#EXT-X-TWITCH-PREFETCH` directives, and `edge.ads.twitch.tv` tracking requests. You can also switch **No-Backup Fallback** between **Strict Strip** (default — zero ad segments passed when live segments exist) and **Mute & Keep** (lets segments flow without stalling while stripping ad metadata/tracking), and disable **Allow 2K / HEVC / AV1** to force H.264 against MediaSource Error `#4000`.
- 🎯 **Playback, Cosmetic & Diagnostics Controls:** Includes **Background Quality Forcelock**, **Preferred Quality** selector (`Source`, `1080p60`, `720p60`, `480p30`, `160p30`, `auto`), **Auto-Mute During Ads** (off by default), targeted display/companion ad hiding, **Debug Logging** with 1-click **Copy Debug Logs**, and **Reset to Defaults**.
- ⚙️ **Main-Thread, XHR & WebWorker Hooks:** Intercepts `window.fetch`, `XMLHttpRequest`, and `window.Worker` at `@run-at document-start`, with a Worker-side emergency ad-stripper fallback if the main-thread bridge times out.

---

## 🏗️ Architecture & Local Build

```text
├── backend/                 # Optional Node.js ESM manifest proxy
│   ├── src/
│   │   ├── config.js        # Env parsing & validation
│   │   ├── cache.js         # Short-TTL cache, stale-if-error & request coalescing
│   │   ├── proxyPool.js     # HTTP/HTTPS/SOCKS5 rotation & cooldown circuit-breaker
│   │   ├── twitchClient.js  # GQL token + Usher manifest fetch & ad detection
│   │   └── server.js        # Express server (/health, /health/details, /playlist/:channel.m3u8)
│   ├── ecosystem.config.js  # PM2 process config
│   ├── .env.example         # Environment template
│   └── package.json
├── src/
│   ├── core/
│   │   ├── config.js        # GM_getValue/GM_setValue store + localStorage fallback
│   │   ├── logger.js        # Ring-buffer logger (300 entries)
│   │   ├── hlsParser.js     # M3U8 parser, ad marker detection & playlist rewriter
│   │   ├── engine.js        # 3-stage pipeline, variant mapping & stall recovery
│   │   ├── qualityLock.js   # Visibility override for background quality lock
│   │   └── hooks.js         # document-start fetch, XHR & Worker interception
│   ├── ui/
│   │   ├── styles.js        # Scoped Apple Liquid Glass & cosmetic CSS
│   │   ├── components.js    # DOM & inline SVG builders
│   │   └── LiquidGlassUI.js # Shadow DOM controller, fullscreen reparenting & toast
│   └── main.js              # Entry point & window.__TWITCH_ADBLOCK__ bridge
├── scripts/build.mjs        # esbuild bundler -> userscript/twitch-adblock.user.js
└── userscript/
    └── twitch-adblock.user.js
```

To check syntax and rebuild the userscript locally:

```bash
npm install
npm run check
npm run build
```

---

## ⚠️ Honest Limitations & Known Issues

- **Strict Mode Buffering / Stutter (Known Trade-Off):** **Strict Mode** (`strictMode: true`, **Strict Strip**) is **enabled by default** to prevent known ad segments from reaching the player. When clean backup streams are unavailable (e.g., during IP-wide ad waves without a Stage 1 proxy, or when GQL backup tokens are rejected), hard-stripping ad segments reduces the player's live buffer and can cause **temporary buffering or playback stutter** until new live segments arrive. If you prefer uninterrupted playback over strict segment removal during heavy ad waves, switch **No-Backup Fallback** to **Mute & Keep** (and optionally enable **Auto-Mute During Ads**) in the **Playback & Quality** card.
- **2K / 1440p Channels:** 2K/1440p streams (HEVC/AV1) are supported out of the box. In pure local mode without a proxy server, 2K streams may stall more easily during ad breaks if backup profiles carry ads or MSE codec switching fails. Disable **Allow 2K / HEVC / AV1** to force H.264 or use Stage 1 (**Use Manifest Proxy**).
- **iOS Native Video Fullscreen:** On iOS Safari, native `<video>` fullscreen uses the OS media player rather than DOM fullscreen, so HTML overlays cannot render inside iOS native video fullscreen.

---

## 🚀 Optional (Advanced): Self-Hosted Manifest Proxy (`/backend`)

If you want clean master manifests from a VPS in an ad-free region (or via upstream HTTP/HTTPS/SOCKS5 proxies), run the included Node.js ESM backend (`>= 20.0.0`). Only `.m3u8` manifests are proxied; video segments (`.ts`/`.m4s`) continue loading directly from Twitch CDN.

### Step-by-Step Setup

1. **Install dependencies & create `.env`:**

   ```bash
   cd backend
   npm install
   cp .env.example .env
   # On Windows PowerShell: Copy-Item .env.example .env
   ```

   Open `backend/.env` and configure `PORT`, `REQUIRE_API_KEY`, `API_KEY`, and optionally `UPSTREAM_PROXIES` (comma-separated `http://`, `https://`, or `socks5://` URLs).

2. **Verify & start the proxy server:**

   ```bash
   cd backend
   npm run check
   npm start
   # or for persistent background execution with PM2:
   pm2 start ecosystem.config.js
   ```

3. **Available endpoints:**
   - `GET /health` – Minimal public health check (`{ status: "ok", uptimeSeconds }`).
   - `GET /health/details` – Detailed cache & proxy pool telemetry (enabled only when `API_KEY` is set; requires `X-Api-Key` header — `?key=` query parameter is deprecated).
   - `GET /playlist/:channel.m3u8` – Clean master manifest (supports `?supported_codecs=...`, `X-Cache: HIT|MISS|STALE`, IP rate-limiting, and optional `API_KEY` auth).

4. **Configure HTTPS (Reverse Proxy):**

   > Browsers on `https://www.twitch.tv` block insecure `http://` requests to external domains. Put a reverse proxy with HTTPS (e.g. **Caddy** or **Nginx + Certbot**) in front of the Node.js server so your proxy is reachable at `https://your-domain.example` (keep `TRUST_PROXY=1` in `.env`).

5. **Enable in the Liquid Glass Control Center:**
   - Click the floating **Adblock** pill to open the Control Center.
   - Under **Manifest Proxy**, enable **Use Manifest Proxy** and enter your **Backend Proxy URL** (e.g. `https://your-domain.example`, without a trailing slash) and optional **API Key**.
   - Confirm your userscript manager's domain prompt once with **Always allow**.

---

## 🐛 Bug Reports & Feedback

Found a bug, a stream with ads slipping through, or a player issue? Please open an **[Issue on GitHub](https://github.com/PlugPlayStudio/twitch-adblock/issues)** (for the diagnostic beta use the **[Beta Bug Report Template](https://github.com/PlugPlayStudio/twitch-adblock/issues/new?template=beta-bug-report.yml)**) and include:

- **Channel name** and whether it was a pre-roll or mid-roll ad
- **Browser & userscript manager version** (Violentmonkey / Tampermonkey)
- **Active settings** from the Control Center (e.g. `Use Manifest Proxy`, `No-Backup Fallback`, `Allow 2K / HEVC / AV1`, `Strict Segment Filter`)
- **Debug logs** (enable **Debug Logging** and click **Copy Debug Logs** in the Diagnostics card)

> 🔒 **Security Notice for Bug Reports:** Never share OAuth tokens, proxy API keys, cookies, `.env` files, or unredacted signed playlist URLs (`token=`, `sig=`, `key=`) in public GitHub issues. Always verify that pasted logs are redacted before submitting.

---

## 🙏 Credits & Acknowledgments

- Backup stream profile concepts and HLS playlist handling inspired by [TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions) (`vaft`).

## 📄 License

[MIT](LICENSE) © 2026 Plug&Play Studio
