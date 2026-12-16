# 🛡️ Security Policy — Plug&Play Studio

## 📦 Supported Versions

Only the **latest release** of **Twitch Adblock** (`v2.0.1`+) by **Plug&Play Studio** is actively maintained and supported with bug fixes and security updates. Older `1.x` releases are deprecated and superseded.

| Version | Status | Notes |
| :--- | :--- | :--- |
| `v2.0.1` (Latest) | ✅ Supported | Actively maintained with bug fixes and security patches |
| `< 2.0.1` (Legacy) | ❌ Unsupported | Automatically superseded via Tampermonkey / Violentmonkey updates |

## 🖥️ Supported Platforms & Devices

| Platform / Device | Status | Browser & Extension Requirements |
| :--- | :--- | :--- |
| 💻 **Desktop (Windows, macOS, Linux)** | ✅ Supported | Chrome, Edge, Brave, Opera, Vivaldi, or Firefox with **Tampermonkey** or **Violentmonkey** (Shadow DOM UI + native fullscreen support) |
| 📱 **Android Smartphones & Tablets** | ✅ Supported | Compatible mobile browsers supporting userscript extensions (e.g., **Firefox**, **Kiwi Browser**, **Edge** — **Violentmonkey** recommended for best tablet performance; Tampermonkey also supported) |
| 🖥️ **Optional Self-Hosted Proxy (`backend/`)** | ✅ Supported | Latest commit on `main` (**Node.js LTS `>= 20.0.0`**) |
| 🍎 **iOS / iPadOS (iPhone & iPad)** | 📅 Planned | Planned for a future update (note: iOS Safari native `<video>` fullscreen does not render DOM overlays) |
| 📺 **Native Twitch Apps (Mobile, Smart TV, Consoles)** | ❌ Not Supported | Browser-only userscript — cannot inject into closed native apps |

## 🚨 Reporting a Vulnerability

If you discover a security vulnerability in the userscript or the optional self-hosted proxy backend maintained by **Plug&Play Studio**, **please do not open a public issue**.

* 🔒 **Private Report:** Submit details privately via **[GitHub Security Advisories](<PLUGPLAY_GITHUB_REPO_URL>/security/advisories/new)** so the issue can be investigated and patched before public disclosure.
* ⏱️ **Response Time:** You can typically expect an initial response within **48–72 hours**.
* 📝 **What to Include:** Affected component (`userscript` or `backend`), device/OS, browser + userscript manager, and clear steps to reproduce.
