🇩🇪 Deutsch | 🇬🇧 [English](README.md)

# 🛡️ Twitch Adblock — von Plug&Play Studio

**1-Klick-Installation für Tampermonkey / Violentmonkey — kein Server erforderlich.**

Twitch Adblock von **Plug&Play Studio** blockiert Pre-Roll- und Mid-Roll-Werbung direkt im Twitch-Player mit einem transparenten Apple **Liquid Glass** Shadow-DOM-Control-Center, einer verschiebbaren Floating-Status-Pill und einer dreistufigen Adblock-Pipeline. Es funktioniert sofort out-of-the-box über einen lokalen Multi-Profile-Backup-Waterfall, strikte Segment-Filterung und Background-Quality-Forcelock – und unterstützt optional einen selbst gehosteten Node.js-Manifest-Proxy (`/backend`).

---

## ⚡ 1-Klick-Installation (ohne Server)

1. Installiere **[Violentmonkey](https://violentmonkey.github.io/)** *(empfohlen — Open Source, leichtgewichtig, beste Performance auf Desktop & Tablets)* oder **[Tampermonkey](https://www.tampermonkey.net/)** *(empfohlen bei vielen Scripts mit Update-Diffs)* in deinem Browser (Chrome, Edge, Firefox oder Brave).
2. **Wichtig für Chrome, Edge & Brave:** Öffne die Erweiterungsseite (`chrome://extensions` bzw. `edge://extensions`), klicke bei Violentmonkey / Tampermonkey auf **Details** und aktiviere **Benutzerskripte zulassen** (bzw. **Entwicklermodus** oben rechts), damit das Userscript ausgeführt werden darf.
3. Installiere das Userscript über das Repository:

   - **Stabile Version (`v2.0.2`, empfohlen für den Alltag):**
     👉 **[Twitch Adblock Stable installieren (`twitch-adblock.user.js`)](https://github.com/PlugPlayStudio/twitch-adblock/raw/main/userscript/twitch-adblock.user.js)**
   - **Öffentliche Diagnose-Beta (`v2.1.0-beta.1`, separater experimenteller Kanal):**
     🧪 **[Twitch Adblock Beta installieren (`twitch-adblock-beta.user.js`)](https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js)**
     *Wichtig: **Deaktiviere `v2.0.2` vorher** — niemals Stable und Beta gleichzeitig ausführen. Siehe [Beta-Release-Notes](docs/beta/BETA_RELEASE_NOTES.md) und [Changelog](CHANGELOG.md). Reguläre `v2.0.2`-Nutzer werden **niemals** automatisch auf die Beta aktualisiert.*

4. Öffne einen beliebigen Livestream auf `https://www.twitch.tv/` – fertig. *(Falls du später den optionalen Manifest-Proxy aktivierst, bestätige die Domain-Abfrage deines Userscript-Managers einmalig mit **Immer erlauben**.)*

> 📱 **Mobile & Tablets:** Auf Android-Smartphones und -Tablets liefert **Violentmonkey** (in Firefox, Kiwi Browser oder Edge) meist die flüssigste Wiedergabe und geringste Speichernutzung. Funktioniert ebenfalls auf `m.twitch.tv` sowie im **[Quetta Browser](https://www.quetta.net/)**.

---

## ✨ Features

- 🪟 **Apple Liquid Glass Control Center & Floating Pill:** Vollständig im Shadow DOM (`#twitch-adblock-ui-host`) gekapselt – mit luftig-transluzenten Glasflächen (`backdrop-filter: blur(36px) saturate(215%) brightness(1.14)`), Specular-Rim-Highlights, federnden iOS-Animationen und nativer Fullscreen-Unterstützung. Die **Adblock**-Pill lässt sich frei verschieben (Position wird gespeichert), während ein nicht-blockierender Live-Toast (`Blocking Ads` / `Ad Break Finished · Stream Clean`) im oberen linken Videobereich Echtzeit-Feedback liefert.
- 🔄 **Dreistufige Adblock-Pipeline:**
  - **Stage 1 – Optionaler Backend-Manifest-Proxy:** Wenn **Use Manifest Proxy** aktiv ist, wird das saubere Master-Manifest über `GET {proxyUrl}/playlist/{channel}.m3u8` (optional mit `X-Api-Key`) abgerufen – bei Timeout (`> 2500 ms`) oder Fehler erfolgt ein lautloser Fallback auf Stage 2.
  - **Stage 2 – Lokaler Multi-Profile-Waterfall:** Prüft bei erkannter Werbung die Top-3-Profile (`ps4`, `android`, `pbp`) parallel per Fast-Race sowie bei Bedarf `autoplay`, `embed` und `popout` über GQL/Usher und tauscht Werbesegmente gegen saubere Live-Segmente aus.
  - **Stage 3 – Strict Mode (`Strict Strip` / `Mute & Keep`) & Codec Guard:** Der **Strict Segment Filter** läuft **standardmäßig aktiv**. Er entfernt ungetauschte Ad-Segmente, Ad-`#EXT-X-DATERANGE` / `#EXT-X-SCTE35-OUT` / `#EXT-X-TWITCH-PREFETCH`-Direktiven sowie `edge.ads.twitch.tv`-Tracking. Über **No-Backup Fallback** lässt sich zwischen **Strict Strip** (Standard) und **Mute & Keep** (lässt Segmente ohne Stall weiterlaufen und strippt Ad-Metadaten/Tracking) wechseln; **Allow 2K / HEVC / AV1** erzwingt bei Bedarf H.264 gegen MediaSource-Error `#4000`.
- 🎯 **Playback-, Kosmetik- & Diagnose-Controls:** Enthält **Background Quality Forcelock**, **Preferred Quality**-Auswahl (`Source`, `1080p60`, `720p60`, `480p30`, `160p30`, `auto`), **Auto-Mute During Ads** (standardmäßig aus), gezieltes Ausblenden von Display-/Companion-Werbeflächen, **Debug Logging** mit 1-Klick **Copy Debug Logs** sowie **Reset to Defaults**.
- ⚙️ **Main-Thread-, XHR- & WebWorker-Hooks:** Fängt `window.fetch`, `XMLHttpRequest` und `window.Worker` bereits bei `@run-at document-start` ab – inklusive lokalem Worker-Notfall-Stripping bei Bridge-Timeout.

---

## 🏗️ Architektur & lokaler Build

```text
├── backend/                 # Optionaler Node.js ESM Manifest-Proxy
│   ├── src/
│   │   ├── config.js        # Env-Parsing & Validierung
│   │   ├── cache.js         # Kurzzeit-Cache, stale-if-error & Request-Coalescing
│   │   ├── proxyPool.js     # HTTP/HTTPS/SOCKS5-Rotation & Cooldown-Circuit-Breaker
│   │   ├── twitchClient.js  # GQL-Token + Usher-Manifest-Abruf & Ad-Detection
│   │   └── server.js        # Express-Server (/health, /health/details, /playlist/:channel.m3u8)
│   ├── ecosystem.config.js  # PM2-Konfiguration
│   ├── .env.example         # Umgebungsvariablen-Vorlage
│   └── package.json
├── src/
│   ├── core/
│   │   ├── config.js        # GM_getValue/GM_setValue Store + localStorage-Fallback
│   │   ├── logger.js        # Ring-Buffer-Logger (300 Einträge)
│   │   ├── hlsParser.js     # M3U8-Parser, Ad-Marker-Erkennung & Playlist-Rewriter
│   │   ├── engine.js        # 3-Stufen-Pipeline, Variant-Mapping & Stall-Recovery
│   │   ├── qualityLock.js   # Visibility-Override für Background Quality Forcelock
│   │   └── hooks.js         # document-start fetch-, XHR- & Worker-Interception
│   ├── ui/
│   │   ├── styles.js        # Gekapseltes Apple Liquid Glass & Kosmetik-CSS
│   │   ├── components.js    # DOM- & Inline-SVG-Helper
│   │   └── LiquidGlassUI.js # Shadow-DOM-Controller, Fullscreen-Reparenting & Toast
│   └── main.js              # Einstiegspunkt & window.__TWITCH_ADBLOCK__ Bridge
├── scripts/build.mjs        # esbuild-Bundler -> userscript/twitch-adblock.user.js
└── userscript/
    └── twitch-adblock.user.js
```

Syntax prüfen und das Userscript lokal neu bauen:

```bash
npm install
npm run check
npm run build
```

---

## ⚠️ Ehrliche Hinweise & bekannte Einschränkungen

- **Buffering / Ruckler im Strict Mode (bekannter Trade-off):** Der **Strict Mode** (`strictMode: true`, **Strict Strip**) ist **standardmäßig aktiv**, damit erkannte Werbesegmente nicht an den Player durchgereicht werden. Wenn jedoch kein sauberer Backup-Stream verfügbar ist (z. B. bei IP-weiten Werbewellen ohne Stage-1-Proxy oder wenn GQL-Backup-Tokens abgelehnt werden), verringert das strikte Entfernen der Ad-Segmente den Live-Puffer – dies kann zu **vorübergehendem Buffering oder kurzen Wiedergaberucklern** führen, bis neue Live-Segmente eintreffen. Wer während starker Werbewellen eine unterbrechungsfreie Wiedergabe bevorzugt, kann unter **Playback & Quality** den **No-Backup Fallback** auf **Mute & Keep** umstellen (und optional **Auto-Mute During Ads** aktivieren).
- **2K- / 1440p-Kanäle:** 2K/1440p-Streams (HEVC/AV1) werden direkt unterstützt. Im reinen Lokalmodus ohne Proxy-Server können 2K-Streams bei Werbeunterbrechungen leichter ins Stocken geraten. Für maximale Stabilität **Allow 2K / HEVC / AV1** deaktivieren oder Stage 1 (**Use Manifest Proxy**) nutzen.
- **iOS Safari Native Video-Fullscreen:** Unter iOS Safari nutzt der Vollbildmodus von `<video>` den nativen OS-Player statt DOM-Fullscreen; HTML-Overlays können dort systembedingt nicht angezeigt werden.

---

## 🚀 Optional (Fortgeschritten): Selbst gehosteter Manifest-Proxy (`/backend`)

Wenn du saubere Master-Manifeste über einen VPS in einer werbefreien Region (oder über Upstream-HTTP/HTTPS/SOCKS5-Proxys) beziehen möchtest, kannst du das enthaltene Node.js-ESM-Backend (`>= 20.0.0`) betreiben. Es werden ausschließlich `.m3u8`-Manifeste geproxyt; Videosegmente (`.ts`/`.m4s`) laden weiterhin direkt vom Twitch-CDN.

### Schritt-für-Schritt-Einrichtung

1. **Abhängigkeiten installieren & `.env` anlegen:**

   ```bash
   cd backend
   npm install
   cp .env.example .env
   # Unter Windows PowerShell: Copy-Item .env.example .env
   ```

   Öffne `backend/.env` und konfiguriere `PORT`, `REQUIRE_API_KEY`, `API_KEY` sowie optional `UPSTREAM_PROXIES` (kommagetrennte `http://`, `https://` oder `socks5://` URLs).

2. **Backend prüfen & starten:**

   ```bash
   cd backend
   npm run check
   npm start
   # oder für den dauerhaften Hintergrundbetrieb mit PM2:
   pm2 start ecosystem.config.js
   ```

3. **Verfügbare Endpunkte:**
   - `GET /health` – Schlanker öffentlicher Health-Check (`{ status: "ok", uptimeSeconds }`).
   - `GET /health/details` – Detaillierte Cache- & Proxy-Pool-Telemetrie (nur aktiv, wenn `API_KEY` gesetzt ist; erfordert `X-Api-Key`-Header — `?key=`-Query-Parameter ist veraltet).
   - `GET /playlist/:channel.m3u8` – Sauberes Master-Manifest (unterstützt `?supported_codecs=...`, `X-Cache: HIT|MISS|STALE`, IP-Rate-Limiting und optionalen `API_KEY`-Schutz).

4. **HTTPS einrichten (Reverse Proxy):**

   > Browser auf `https://www.twitch.tv` blockieren unsichere `http://`-Anfragen an externe Domains. Schalte einen HTTPS-Reverse-Proxy (z. B. **Caddy** oder **Nginx + Certbot**) vor den Node.js-Server, sodass dein Proxy unter `https://deine-domain.example` erreichbar ist (`TRUST_PROXY=1` in `.env` belassen).

5. **Im Liquid Glass Control Center aktivieren:**
   - Klicke auf die schwebende **Adblock**-Pill, um das Control Center zu öffnen.
   - Aktiviere unter **Manifest Proxy** die Option **Use Manifest Proxy** und trage deine **Backend Proxy URL** (z. B. `https://deine-domain.example`, ohne abschließenden Slash) sowie optional deinen **API Key** ein.
   - Bestätige die Domain-Abfrage deines Userscript-Managers einmalig mit **Immer erlauben**.

---

## 🐛 Fehlerberichte & Feedback

Du hast einen Bug gefunden, Werbung kommt durch oder der Player macht Probleme? Bitte öffne ein **[Issue auf GitHub](https://github.com/PlugPlayStudio/twitch-adblock/issues)** (für die Diagnose-Beta bitte die **[Beta-Fehlerberichtsvorlage](https://github.com/PlugPlayStudio/twitch-adblock/issues/new?template=beta-bug-report.yml)** oder [BUG_REPORT_TEMPLATE.md](docs/beta/BUG_REPORT_TEMPLATE.md) nutzen) mit folgenden Angaben:

- **Kanalname** und ob es sich um eine Pre-Roll- oder Mid-Roll-Werbung handelte
- **Browser & Userscript-Manager-Version** (Violentmonkey / Tampermonkey)
- **Aktive Einstellungen** aus dem Control Center (z. B. `Use Manifest Proxy`, `No-Backup Fallback`, `Allow 2K / HEVC / AV1`, `Strict Segment Filter`)
- **Debug-Logs** (**Debug Logging** aktivieren und im Bereich *Diagnostics* auf **Copy Debug Logs** klicken)

> 🔒 **Sicherheitshinweis für Fehlerberichte:** Teile niemals OAuth-Tokens, Proxy-API-Keys, Cookies, `.env`-Dateien oder unbereinigte signierte Playlist-URLs (`token=`, `sig=`, `key=`) in öffentlichen GitHub-Issues. Prüfe vor dem Absenden, dass eingefügte Logs vollständig bereinigt sind.

---

## 🙏 Danksagung & Credits

- Backup-Stream-Profile und HLS-Playlist-Handling inspiriert von [TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions) (`vaft`).

## 📄 Lizenz

[MIT](LICENSE) © 2026 Plug&Play Studio
