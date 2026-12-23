<div align="center">

<h1>🛡️ PlugPlayStudio – Twitch Adblock</h1>

<p><strong>1-Klick-Twitch-Adblock-Userscript für Tampermonkey &amp; Violentmonkey — kein Server erforderlich.</strong></p>

<p>
  <a href="https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.1"><img src="https://img.shields.io/badge/release-v2.1.1-0a84ff?style=for-the-badge" alt="Release v2.1.1" /></a>
  <a href="https://github.com/PlugPlayStudio/twitch-adblock/raw/main/userscript/twitch-adblock.user.js"><img src="https://img.shields.io/badge/stable-v2.1.1-2ea44f?style=for-the-badge" alt="Stable v2.1.1" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6e7681?style=for-the-badge" alt="Lizenz MIT" /></a>
  <img src="https://img.shields.io/badge/browsers-Chrome%20%7C%20Edge%20%7C%20Firefox%20%7C%20Brave-8957e5?style=for-the-badge" alt="Browser" />
  <img src="https://img.shields.io/badge/core%20tests-416%2F416%20PASS-2ea44f?style=for-the-badge" alt="Core-Tests 416/416 PASS" />
</p>

<p>
  🇬🇧 <a href="README.md">English</a> &nbsp;|&nbsp; 🇩🇪 <strong>Deutsch</strong> &nbsp;|&nbsp;
  <a href="CHANGELOG.md">Changelog</a> &nbsp;|&nbsp;
  <a href="docs/release/RELEASE_NOTES_v2.1.1.md">v2.1.1 Release Notes</a> &nbsp;|&nbsp;
  <a href="SECURITY.md">Sicherheit</a> &nbsp;|&nbsp;
  <a href="https://buymeacoffee.com/giginotv">☕ Unterstützen</a>
</p>

</div>

---

**PlugPlayStudio – Twitch Adblock** blockiert Pre-Roll- und Mid-Roll-Werbung auf Twitch lokal im Browser – mit einer dreistufigen Manifest-Pipeline, zeitachsen-geprüften Clean-Source-Handoffs, kontextisolierter Wiedergabewiederherstellung und einem transluzenten **Liquid Glass 2.0** Shadow-DOM-Bedienfeld. Kein externer Server, kein Account und keine Telemetrie erforderlich.

---

## 🚀 Schnellinstallation

1. Installiere **[Violentmonkey](https://violentmonkey.github.io/)** *(empfohlen — leichtgewichtig und Open Source)* oder **[Tampermonkey](https://www.tampermonkey.net/)** in **Chrome**, **Edge**, **Firefox** oder **Brave**.
2. **Chrome, Edge & Brave:** Öffne `chrome://extensions` (bzw. `edge://extensions`), klicke bei deinem Userscript-Manager auf **Details** und aktiviere **Benutzerskripte zulassen** (bzw. **Entwicklermodus**).
3. Wähle **genau einen** Kanal *(Stable und Beta niemals gleichzeitig aktivieren)*:

| Kanal | Version | Installationslink | Status |
| :--- | :--- | :--- | :--- |
| **Stable (`main`)** | `v2.1.1` (`aaf01136fe924b12`) | [Stable installieren (`twitch-adblock.user.js`)](https://github.com/PlugPlayStudio/twitch-adblock/raw/main/userscript/twitch-adblock.user.js) | Aktuelle öffentliche Stable-Version |
| **Vorherige Stable** | `v2.1.0` | [GitHub-Tag `v2.1.0`](https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.0) | Rollback-Ziel (`v2.0.2` ebenfalls erhalten) |
| **Diagnose-Beta (`beta`)** | `v2.1.0-beta.1` | [Beta installieren (`twitch-adblock-beta.user.js`)](https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js) | Separater experimenteller Diagnose-Kanal |

4. Öffne einen beliebigen Livestream auf `https://www.twitch.tv/` und klicke auf die schwebende **Adblock**-Pill.

> **Upgrade-Hinweis:** Deaktiviere oder entferne vor der Aktivierung von `v2.1.0` (oder `v2.1.0-beta.1`) jede ältere Kopie (`v2.0.2` oder Beta), damit nur eine einzige Instanz läuft.

---

## ✨ Neuerungen in v2.1.0

- **🎨 Liquid Glass UI 2.0 & Personalisierung** — Überarbeitetes Shadow-DOM-Bedienfeld mit HEX/RGB/Preset-Akzentfarben, Live-Vorschau, Performance Mode, Reduced Motion und responsivem Layout.
- **🛡️ Verbesserte Pre-Roll- & Mid-Roll-Behandlung** — Kontextisolierte Clean-Source-Akquise, verbesserte `#EXT-X-MAP`- / PTS- / fMP4-Zeitachsenprüfungen, adaptive Wartebudgets und weniger vermeidbare HLS-GAP-Fallbacks.
- **📺 Picture-by-Picture- & Werbe-Overlay-Korrekturen** — Szenario-A/B/C/D-Verarbeitung verhindert vorzeitiges Schließen des Seitenplayers bzw. `recovery-timeout` während bestätigter Clean-Handoffs; gezielte kosmetische Filterung verbirgt Werbelabels, Countdowns und Klickflächen bei vollem Schutz von Steuerung und Chat.
- **📊 Persistenter Werbezähler & Multi-Tab-Sync** — Konfliktfreier CRDT-v2-Statistikspeicher mit Trennung von Gesamt- und Sitzungszähler, Echtzeitsynchronisation über `GM_addValueChangeListener`, `BroadcastChannel`, `storage`-Events und `navigator.locks`.
- **🔄 Autonome Recovery & Playback Watchdog** — Begrenzte Stall-/Freeze-Behandlung, disjunktes MSE-Buffer-Resync, erweiterter Schutz manueller Pausen sowie passiver Beobachter nach erschöpftem Retry-Budget.
- **🛟 Automatic Safe Mode** — Aktiviert sich selbstständig bei wiederholten bestätigten Fehlern (niemals bei gesunder Wiedergabe oder manueller Pause), hält die Werbeblockierung aktiv, zeigt den Status in der UI an und beendet sich automatisch nach nachhaltigem Wiedergabefortschritt.
- **🎯 QualityLock-Verbesserungen** — Bewahrt Hintergrund- und Wunschqualität und verschiebt spekulative Qualitätswiederherstellungen sicher während Safe Mode oder aktiver Werbung.
- **⚡ Performance & Speicherbegrenzung** — Überspringt reine Chat-Nachrichten-Mutationen bei kosmetischen DOM-Scans und begrenzt alle Event-Maps, Caches, Worker-Register und Log-Puffer.

---

## 📸 Screenshots

> Screenshots der finalen **Liquid Glass 2.0**-Oberfläche liegen noch nicht im öffentlichen Repository (`docs/` / `assets/`). Nach der Veröffentlichung von `v2.1.0` können Desktop- und Theatermodus-Screenshots hier ergänzt werden.

---

## 🛡️ Werbeblockierung

Twitch Adblock arbeitet lokal bei `@run-at document-start` über `fetch`, `XMLHttpRequest` und `Web Worker` in drei Stufen:

| Stufe | Mechanismus | Aufgabe |
| :--- | :--- | :--- |
| **Stage 1** | Optionaler selbst gehosteter Manifest-Proxy (`backend/`) | Lädt saubere `.m3u8`-Master-Manifeste bei expliziter Aktivierung; lautloser Fallback bei Timeout (`> 2500 ms`) oder Fehler. |
| **Stage 2** | Lokaler Multi-Profile-Waterfall (`embed`, `popout`, `autoplay`, `picture-by-picture`, `android`) | Beschafft werbefreie Kandidaten-Playlists mit Sequenzabgleich, Zeitachsenprüfung und Profil-Cooldowns. |
| **Stage 3** | Strikter Segmentfilter & sequenzausgerichteter HLS-GAP-Fallback | Entfernt Werbesegmente sowie `#EXT-X-DATERANGE`-/SCTE35-Metadaten und blockiert `edge.ads.twitch.tv`-Tracking ohne unechte Erfolgsmeldungen. |

- **Kosmetischer & Klick-Schutz:** Verbirgt erkannte Werbe-/Commercial-Break-Overlays, Countdowns und CTA-Ebenen (`Weitere Informationen`, `Learn More`, `More Information`, `Visit Advertiser`) und schützt Player-Steuerung, Chat, Dialoge, Abos sowie die eigene Erweiterungs-UI.

---

## ⚡ Wiedergabe & Performance

- **Adaptive Wartebudgets:** Stimmt Clean-Source-Anfragen auf den tatsächlich gemessenen Videopuffer ab, um vermeidbares Buffering und GAP-Fallbacks zu minimieren.
- **Chat-Mutations-Skip:** Reine Twitch-Chat-Unterbäume (`chat-scroller`, `chat-scrollable-area__message-container`, `[role="log"]`) werden beim kosmetischen Scannen übersprungen; Chat-Promos und Player-Overlays bleiben aktiv.
- **Begrenzter Speicher & sauberes Teardown:** Event-Caches, Worker-Register, Log-Ringpuffer (`max. 2000 Einträge` / `4 MB`) und Multi-Tab-Statistiken (`<= 200` Event-Keys pro Metrik, `<= 64` Tab-Zähler) sind strikt begrenzt und werden in `destroy()` sauber freigegeben.
- **Kein Hintergrund-Polling:** Statistik-Sync und UI-Aktualisierungen arbeiten ereignisgesteuert.

---

## 🔄 Autonome Recovery

- **Freeze- & Leerpuffer-Behandlung:** Erkennt Stillstand, `readyState 2`/Black-Screen-Hänger und erschöpfte Videopuffer anhand von `currentTime` und nativen decodierten Frames.
- **Disjunktes MSE-Resync:** Korrigiert extreme Zeitachsenlücken abgesichert ohne willkürliche Zeitstempel-Manipulation.
- **Picture-by-Picture-Abgleich:** Trennt Haupt- und Seitenplayer (`pbp-side`), erhält den Seitenplayer bis zu nachgewiesenem Hauptplayer-Fortschritt (`>= 3,0 s` / `>= 3` Samples / `>= 1,5 s` Fortschritt) und schützt die Wiederherstellung mit einem 30-s-Post-Restore-Watchdog.
- **Schutz manueller Pausen:** Respektiert Pausen über Player-UI, Tastatur, Multimedia-Tasten, `MediaSession`, Picture-in-Picture, Vollbild, Theatermodus, Hintergrund-Tabs sowie unbekannte Pausenursprünge (`unknown-preserved`).
- **Passiver Budget-Beobachter:** Selbst nach erschöpftem Retry-Budget beobachtet ein passiver Nur-Lese-Monitor die Rückkehr stabiler Live-Wiedergabe, damit der Safe Mode ohne konkurrierende `play()`/`seek()`-Aufrufe selbstständig endet.

---

## 🛟 Automatic Safe Mode

- **Automatische Aktivierung:** Greift ausschließlich bei wiederholten bestätigten Fehlern (z. B. Recovery-Timeouts, Decoder-Stalls, inkompatible Timelines, wiederholte Auto-Pausen oder Recovery-Konflikte) — **niemals** bei normaler Wiedergabe, kurzem Buffering oder manueller Pause.
- **Werbeblockierung bleibt aktiv:** Safe Mode deaktiviert **niemals** die Werbeblockierung und leitet keine Werbung als Recovery-Strategie durch.
- **Automatischer Austritt mit Hysterese:** Endet selbstständig erst nach Mindest-Verweildauer, aufeinanderfolgenden gesunden Prüfungen, gültigem Player-Zustand und kompatibler Zeitachse.
- **Klare UI- & Log-Sichtbarkeit:** Zeigt `Safe Mode Active · <reason>` im Watchdog-Slot an und protokolliert Ursache, Eintritt, Recovery-Ergebnis und Austritt im manuellen Copy/Paste-Debug-Bericht.

---

## 🎯 QualityLock

- Bewahrt deine **Preferred Quality** (`Source`, `1080p60`, `720p60`, `480p30`, `160p30` oder `auto`) und schützt gegen Qualitätsabfall in Hintergrund-Tabs.
- Stellt die ursprüngliche Streamqualität nach Werbeunterbrechungen oder Safe-Mode-Austritt automatisch wieder her, sofern verfügbar.
- Respektiert manuelle Qualitätswechsel, Kanalwechsel, Player-Neuerstellungen, Benutzerpausen und Netzwerkfehler ohne spekulative Downgrades im Safe Mode.

---

## 📊 Werbestatistiken

- **Persistenter Gesamt- & Sitzungszähler:** Die schwebende Pill zeigt den dauerhaften Gesamtzähler (`total`), das Panel ergänzt `· X sess.` plus Hover-Aufschlüsselung (`Detected`, `Unconfirmed`, `Failed`).
- **Ehrliche Zählweise:** Gezählt werden nur **bestätigt** unterdrückte Werbeunterbrechungen – keine bloße Erkennung, Tracking-Requests, Duplikat-Refreshes, Quartile oder fehlgeschlagenen/Safe-Fallback-Blöcke. Kosmetisch ausgeblendete Labels (`data-ta-cosmetic-hidden="ta-cosmetic-*"`) lösen keine falschen Widerlegungen mehr aus; echt sichtbare, unverborgene Werbelabels widerlegen weiterhin ehrlich.
- **Multi-Tab- & Neustart-sicher:** CRDT-v2-Zustand (`baseCounts`, LWW-Element-Set, Widerlegungs-Tombstones, Per-Tab-G-Counter, `resetGeneration`), synchronisiert über `GM_addValueChangeListener`, `BroadcastChannel`, `storage`-Events und `navigator.locks`. Manueller Reset wirkt tabübergreifend.

---

## 🎨 Personalisierung

- **Liquid Glass 2.0 Shadow-DOM-UI** isoliert in `#twitch-adblock-ui-host` mit Vollbild- und Theatermodus-Kompatibilität.
- **Akzentfarbwähler:** HEX/RGB-Eingabe, Presets, Live-Vorschau und automatische Speicherung.
- **Performance Mode & Reduced Motion:** Leichtere Darstellung und reduzierte Animationen nach Wunsch.
- **Verschiebbare Status-Pill:** Position wird dauerhaft gespeichert.

---

## 🌐 Browser-Kompatibilität

| Browser / Plattform | Status | Hinweise |
| :--- | :--- | :--- |
| **Google Chrome** (Desktop) | ✅ Automatisiert & Fixture-validiert | Getestet auf Chrome/159 (`ADR-020` 120s, autonomer Safe-Mode-E2E, Multi-Tab `24/24`, Cosmetic `22/22`, Userscript `14/14`). |
| **Microsoft Edge** (Desktop) | ✅ Automatisiert & Fixture-validiert | Getestet auf Edge/159 (`ADR-020` 120s, autonomer Safe-Mode-E2E, Multi-Tab `24/24`, Cosmetic `22/22`, Userscript `14/14`). |
| **Mozilla Firefox** (Desktop) | ✅ Automatisiert & Fixture-validiert | Getestet auf Firefox/162 (`ADR-020` 120s, autonomer Safe-Mode-E2E, Multi-Tab `24/24`, Cosmetic `22/22`, Userscript `14/14`). Xray-sicheres Inline-Worker-Wrapping. |
| **Brave** (Desktop) | 🟡 Community / vorherige Live-Berichte | Chromium-kompatibel; **Benutzerskripte zulassen** in `brave://extensions` aktivieren. Finale `v2.1.0`-Live-Prüfung ausstehend. |
| **Android / Quetta Tablet** | ⏳ Feldtest ausstehend | Physischer Tablet-Test (**Quetta**) ist noch offen; **Violentmonkey** empfohlen. |
| **iOS Safari** | 📅 Geplant / eingeschränkt | Natives iOS-`<video>`-Vollbild rendert keine HTML-Overlays. |
| **Native Twitch-Apps / Smart TVs** | ❌ Nicht unterstützt | Reines Browser-Userscript. |

---

## 📦 Installation & Updates

### Standard-Installation & automatische Updates
1. Deaktiviere oder entferne ältere `Twitch Adblock`-Kopien (`v2.0.2` oder `v2.1.0-beta.1`).
2. Installiere das Userscript in **Violentmonkey** oder **Tampermonkey**.
3. **Automatische Updates (`v2.1.0+`):** Stable verwendet `@updateURL` → `main/userscript/twitch-adblock.meta.js` und `@downloadURL` → `main/userscript/twitch-adblock.user.js`. Der Beta-Kanal (`beta`) bleibt vollständig getrennt (`twitch-adblock-beta.{meta,user}.js`, eigener Namespace).
4. **Rollback auf `v2.0.2`:** `v2.1.0` deaktivieren/deinstallieren und `v2.0.2` vom GitHub-Release-Tag `v2.0.2` neu installieren.

### Optionaler selbst gehosteter Manifest-Proxy (`/backend`)
Benötigt **Node.js `>= 20.0.0`**. Nur `.m3u8`-Manifeste werden geproxyt; Videosegmente laufen direkt über das Twitch-CDN.

```bash
cd backend
npm install
cp .env.example .env   # PowerShell: Copy-Item .env.example .env
npm run check
npm start              # oder: pm2 start ecosystem.config.js
```

Hinter einem HTTPS-Reverse-Proxy (z. B. Caddy oder Nginx + Certbot) betreiben und `https://your-domain.example` (plus optional `X-Api-Key`) im Bereich **Manifest Proxy** eintragen. Endpunkte: `GET /health`, `GET /health/details` (API-Key), `GET /playlist/:channel.m3u8`.

### Aus Quellcode bauen

```bash
npm install
npm run check
npm run build
# Ausgabe: userscript/twitch-adblock.user.js + userscript/twitch-adblock.meta.js
```

---

## ⚙️ Einstellungen

| Einstellung | Standard | Beschreibung |
| :--- | :--- | :--- |
| **Enabled** | `true` | Hauptschalter für Werbeblockierung und UI-Filterung. |
| **Strict Segment Filter** | `true` | Entfernt ungetauschte Werbesegmente, Ad-Metadaten und Tracking-Requests. |
| **No-Backup Fallback** | `stream-continuity` | Verhalten bei vorübergehend fehlenden sauberen Backup-Quellen. |
| **Background Quality Forcelock** | `true` | Verhindert Qualitätsabfall in Hintergrund-Tabs. |
| **Preferred Quality** | `chunked` (Source) | Zielqualität nach Werbeunterbrechungen (`Source`, `1080p60`, `720p60`, `480p30`, `160p30`, `auto`). |
| **Allow 2K / HEVC / AV1** | `true` | Deaktivieren, um bei Codec-Fehlern (`#4000`) H.264 zu erzwingen. |
| **Use Manifest Proxy** | `false` | Optionaler Stage-1-Proxy-Server. |
| **Akzentfarbe / Performance / Reduced Motion** | Standard-Glas | Personalisiert die Liquid-Glass-2.0-Oberfläche. |
| **Debug Logging** | `false` | Aktiviert redigierte Diagnose-Logs für manuelle Copy/Paste-Fehlerberichte. |

---

## 🔧 Fehlerbehebung

- **Script erscheint nicht auf Twitch:** Prüfe, ob **Benutzerskripte zulassen** / **Entwicklermodus** aktiviert ist und nur **eine** Kopie läuft.
- **Buffering bei starken Werbewellen:** Wenn alle Backup-Profile ohne Proxy Werbung liefern, pausiert der sequenzausgerichtete HLS-GAP-Fallback Werbeslots bis zur Rückkehr sauberer Medien.
- **Schwarzer Bildschirm / Fehler `#4000` bei 2K/HEVC:** **Allow 2K / HEVC / AV1** deaktivieren, um H.264 zu erzwingen.
- **Werbezähler bleibt auf `0`:** Der Zähler steigt erst nach **bestätigter** Unterdrückung mit fortschreitender sauberer Wiedergabe (nicht bei bloßer Erkennung oder Tracking-Blocks).
- **Safe Mode bleibt sichtbar:** Kurz auf stabile Live-Wiedergabe warten; der Safe Mode endet nach Ablauf der Verweildauer automatisch.
- **Doppelter Seitenplayer bleibt offen:** **Debug Logging** aktivieren, Logs direkt kopieren und ein Issue eröffnen.

---

## 🔒 Datenschutz

- **Keine Telemetrie:** Keine Analytics, keine Tracking-Beacons, keine automatischen Uploads.
- **Lokal zuerst:** Läuft vollständig im Browser, solange kein eigener Proxy aktiviert wird.
- **Nur Copy/Paste-Diagnose:** Debug-Logs liegen in einem begrenzten lokalen Ringpuffer und verlassen das Gerät erst per Klick auf **Debug-Logs kopieren**.
- **Integrierte Redigierung:** Heuristische Bereinigung entfernt Tokens, Signaturen, Cookies, API-Keys, Tracking-IDs (`did`/`uid`/`aid`/`sid`/`tcor`/`pid`), IPv4/IPv6-Adressen, lokale Pfade, Extension-IDs und E-Mail-Adressen. Logs vor dem Posten immer kurz prüfen.
- **Berechtigungen:** `@grant GM_getValue`, `GM_setValue`, `GM_addValueChangeListener`, `GM_removeValueChangeListener`, `GM_xmlhttpRequest`, `@connect *` (nur für freiwillig konfigurierte Proxy-Domains). Siehe [SECURITY.md](SECURITY.md).

---

## 🐛 Fehler melden

Eröffne ein **[GitHub Issue](https://github.com/PlugPlayStudio/twitch-adblock/issues/new/choose)**:

- Für `v2.1.0`: **[Bug Report (v2.1.0)](.github/ISSUE_TEMPLATE/bug-report.yml)**
- Für `v2.1.0-beta.1`: **[Diagnostic Beta Bug Report](.github/ISSUE_TEMPLATE/beta-bug-report.yml)**
- Für Sicherheitslücken: vertraulich über **[GitHub Security Advisories](https://github.com/PlugPlayStudio/twitch-adblock/security/advisories/new)**

Bitte Build-ID (`79ad9c0f39927dc1`), Betriebssystem/Gerät, Browser + Version, Userscript-Manager + Version, Twitch-Kanal, Schritte zur Reproduktion und die redigierten Logs aus **Debug-Logs kopieren** beifügen.

---

## ⚠️ Bekannte Einschränkungen

- **Keine 100-%-Garantie:** Twitch ändert Werbung und Player-Verhalten regelmäßig; Werbung oder Unterbrechungen können weiterhin auftreten.
- **10 offene externe Live-Blocker:** Die finale Live-Feldprüfung bei realer Twitch-Werbung steht vor der öffentlichen Freigabe noch aus (`P05-23`, `07.06.2`, `07.06.3`, `07.06.4-live`, `P07-TABLET-QUETTA`, `P07-NATIVE-FULLSCREEN`, `P07-PBP-SCENARIO-A-LIVE`, `P07-LIVE-ELIASN97-TIMELINE`, `P07-LIVE-ELIASN97-OVERLAYS`, `P07-LIVE-ELIASN97-COUNTER`).
- **Feldtests in echten Erweiterungen:** `GM_addValueChangeListener`-Cross-Tab-Sync wurde mit simulierten Adaptern und nativen Browser-Multi-Tab-Tests geprüft; Live-Prüfungen in installiertem Tampermonkey und Violentmonkey stehen noch aus.
- **Gleichzeitiges Schließen zweier Tabs:** Ohne transaktionales `IndexedDB` verbleibt ein theoretisches Sub-ms-Race-Fenster, wenn zwei Tabs gleichzeitig schreiben und sofort schließen.
- **QualityLock in Single-Rendition-Fixture:** Per Unit-Test (`7/7 PASS`) geprüft; Multi-Rendition-Downgrade → Safe-Mode-Austritt → Restore im Live-Test bleibt offen.
- **Historische ~28,5-s-Auto-Pause:** Trat in neueren Läufen nicht erneut auf; die ursprüngliche Ursache bleibt unbewiesen.

---

## 📋 Changelog

Die vollständige öffentliche Versionshistorie steht in **[CHANGELOG.md](CHANGELOG.md)**, die detaillierten Kandidaten-Hinweise in **[docs/release/RELEASE_NOTES_v2.1.0.md](docs/release/RELEASE_NOTES_v2.1.0.md)**.

---

## 🗺️ Roadmap

- **Aktuell (`v2.1.0`):** Veröffentlichte Stable-Version (`79ad9c0f39927dc1`) mit dokumentierten offenen Live-Feldprüfungen.
- **Nächster Schritt (`v2.1.1+` — Wartung & Optimierung):** Laufende Anpassungen an Twitch-Änderungen, Community-Bugfixes, Mobile-/Quetta-Feinschliff und optionale Performance-Optimierungen.

---

## 🤝 Mitwirken

Fehlerberichte mit redigierten Copy/Paste-Logs, nachvollziehbaren Schritten und gezielte Pull Requests gegen den Quellcode (`src/`, `backend/src/`) sind willkommen. Bitte keine Secrets oder privaten Logs committen und generierte Bundles (`userscript/*.user.js`) niemals manuell editieren (immer über `npm run build`).

---

## ☕ Unterstützen

Wenn dir Twitch Adblock hilft, kannst du die Weiterentwicklung über **[Buy Me a Coffee](https://buymeacoffee.com/giginotv)** unterstützen.

---

## 🙏 Danksagung

Konzepte zu Backup-Profilen und HLS-Verarbeitung wurden inspiriert von [TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions) (`vaft`).

## 📄 Lizenz

[MIT](LICENSE) © 2026 PlugPlayStudio
