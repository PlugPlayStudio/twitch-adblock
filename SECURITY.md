# 🛡️ Security Policy — Plug&Play Studio

## 📦 Supported Versions

Only the **latest stable release** of **Twitch Adblock** (`v2.1.1`) by **Plug&Play Studio** is actively supported. Older `1.x` and `< 2.0.2` releases are deprecated and unsupported.

| Version | Status | Notes |
| :--- | :--- | :--- |
| `v2.1.1` (Latest Stable) | ✅ Supported | Current public stable release (`main`, build `aaf01136fe924b12`) |
| `v2.1.0` (Previous Stable) | 🔙 Rollback | Preserved tag on GitHub (`v2.0.2` also kept) |
| `v2.1.0-beta.1` (`beta`) | 🧪 Diagnostic Beta | Separate experimental diagnostic channel |
| `< 2.0.2` (Legacy) | ❌ Unsupported | Superseded; please update to `v2.1.1` |

## 🖥️ Supported Platforms & Devices

| Platform / Device | Status | Browser & Extension Requirements |
| :--- | :--- | :--- |
| 💻 **Desktop (Windows, macOS, Linux)** | ✅ Supported | Chrome, Edge, Brave, Opera, Vivaldi, or Firefox with **Tampermonkey** or **Violentmonkey** (Shadow DOM UI + native fullscreen support) |
| 📱 **Android Smartphones & Tablets** | ✅ Supported | Compatible mobile browsers supporting userscript extensions (e.g., **Firefox**, **Kiwi Browser**, **Edge** — **Violentmonkey** recommended for best tablet performance; Tampermonkey also supported) |
| 🖥️ **Optional Self-Hosted Proxy (`backend/`)** | ✅ Supported | Latest commit on `main` (**Node.js LTS `>= 20.0.0`**) |
| 🍎 **iOS / iPadOS (iPhone & iPad)** | 📅 Planned | Planned for a future update (note: iOS Safari native `<video>` fullscreen does not render DOM overlays) |
| 📺 **Native Twitch Apps (Mobile, Smart TV, Consoles)** | ❌ Not Supported | Browser-only userscript — cannot inject into closed native apps |

## 🔐 Userscript Permissions & Privacy

- **Native Operation:** Twitch Adblock runs locally in the browser without requiring any external proxy server, account, or telemetry. When **Use Manifest Proxy** is disabled (`useProxy: false`), no requests are sent to any proxy backend.
- **`@connect *`:** Required solely so users who voluntarily configure a self-hosted proxy URL can reach their own custom domain via `GM_xmlhttpRequest`.
- **`@grant GM_getValue`, `GM_setValue`, `GM_addValueChangeListener`, `GM_removeValueChangeListener`, `GM_xmlhttpRequest`:** Used for private userscript configuration/credential storage, event-driven cross-tab statistics sync (`v2.1.0`), and optional proxy requests.
- **Log Redaction Scope:** Built-in log redaction uses heuristic pattern matching as defense-in-depth and cannot guarantee detection of every conceivable secret format; always review exported logs before sharing.

## 🛡️ Optional Proxy Backend Production Configuration

The `backend/` server is strictly optional. If you choose to self-host it in production:

- **`REQUIRE_API_KEY=true` + strong `API_KEY`:** Always enable authentication when the proxy is reachable beyond localhost, and send the key via the `X-Api-Key` header.
- **`ALLOW_QUERY_API_KEY=false`:** Recommended in production so API keys are not passed via `?key=` query parameters (which can appear in reverse-proxy access logs). Currently defaults to `true` for backwards compatibility.
- **`HOST`:** Defaults to `0.0.0.0`; bind to `127.0.0.1` when running behind a local reverse proxy on the same host.
- **`TRUST_PROXY`:** Set to `1` (or the exact hop count) behind Caddy, Nginx, or Cloudflare so rate-limiting uses the real client IP; set to `false` if exposed directly without a reverse proxy.
- **`HTTPS`:** Terminate TLS (`https://`) at a reverse proxy in front of the backend, as browsers on `https://www.twitch.tv` block mixed-content `http://` requests.

## 🚨 Reporting a Vulnerability

If you discover a security vulnerability in the userscript or the optional self-hosted proxy backend maintained by **Plug&Play Studio**, **please do not open a public issue**.

* 🔒 **Private Report:** Submit details privately via **[GitHub Security Advisories](https://github.com/PlugPlayStudio/twitch-adblock/security/advisories/new)** so the issue can be investigated and patched before public disclosure.
* 📝 **What to Include:** Affected component (`userscript` or `backend`), device/OS, browser + userscript manager, and clear steps to reproduce (redact any tokens, API keys, or cookies).
