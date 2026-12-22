# PlugPlayStudio – Twitch Adblock `2.1.0-beta.1` (Öffentliche Diagnose-Beta)

> **Experimenteller Entwicklungsstatus:** Dies ist eine **separate öffentliche Diagnose-Beta** (`2.1.0-beta.1`, Build-ID `1a5198314bbbfc1b`). Sie dient der freiwilligen Sammlung bereinigter Fehlerberichte aus realen Browser-, Geräte-, Userscript-Manager- und Werbesituationen (einschließlich mobiler Browser wie Quetta).  
> **Die reguläre stabile Version `2.0.2` bleibt unverändert.** Es findet keine automatische Migration regulärer Nutzer zur Beta statt.

---

## Release-Artefakte & Prüfsummen

| Datei | Zweck | Größe | SHA-256 |
| :--- | :--- | ---: | :--- |
| `twitch-adblock-beta.user.js` | Separates Beta-Userscript (`@version 2.1.0-beta.1`) | `640790` Bytes | `8823AEBE248CF58670732F62340CFE38BE5895360EF99658EA5560BF9C81238C` |
| `twitch-adblock-beta.meta.js` | Separates Update-Metadatenfile | `869` Bytes | `863CDC158E6D6BE18E9BED8275FE397D3BB82FFE76ACE46E59A394FF74C55352` |

- **Userscript-Name:** `Twitch Adblock (Beta - Diagnostics)`
- **Separater Namespace:** `https://github.com/PlugPlayStudio/twitch-adblock/beta`
- **Dauerhafter Beta-Update-Kanal (`beta`-Branch):**
  - `@updateURL`: `https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.meta.js`
  - `@downloadURL`: `https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js`
- **Build-ID (im Copy/Paste-Log):** `1a5198314bbbfc1b`

---

## Neue Funktionen & Verbesserungen gegenüber `2.0.2`

- **Liquid Glass UI 2.0 & Personalisierung (Design-Freeze):** Überarbeitetes Shadow-DOM-Kontrollzentrum mit Farbpersonalisierung (HEX/RGB/Presets/Live-Vorschau), Performance Mode, Reduced Motion, responsiver Darstellung und Theatermodus-Kompatibilität.
- **Isolierte Multi-Player- & MediaContext-Architektur:** Saubere Trennung von Haupt- und Seitenplayer (`pbp-side`), Worker-Instanzen, Clean Candidates und Recovery-Timern.
- **Stream-Continuity- & Pre-/Mid-Roll-Härtung:**
  - Verbesserte `#EXT-X-MAP`-Kompatibilität für tokenisierte `*.ttvnw.net`-Init-Dateien bei unverändert strenger Ablehnung abweichender Init-Segmente.
  - Same-Codec-Fallback auf kompatible niedrigere Auflösungen bei Refresh-Pre-Roll mit späterer Qualitätswiederherstellung.
  - Kontextbezogene Reacquire-Cooldowns & Profil-Rotation bei kontaminierten Kandidaten.
  - Korrekter GAP-Fallback für 16-Segment-Twitch-LL-HLS-Werbephasen mit trailing `#EXT-X-TWITCH-PREFETCH:`.
  - Migration alter `mute-keep`-Einstellungen auf `stream-continuity` (Audio/Mute bleibt unangetastet).
- **Ehrliche Statusanzeigen:** Verhindert falsches `Idle` / `Live Playlist Restored`, solange in einem Haupt- oder Seitenplayer noch Werbung aktiv ist (`Ad Slot Gap`, `Side-Player Ad Active`).
- **Gezielte Diagnose & Pause-Schutz (`07.06.1`–`07.06.4`):**
  - Respektiert globale Medientasten, `navigator.mediaSession`, Picture-in-Picture, Fullscreen, Theatermodus, Hintergrund-Tabs und unbekannte Pause-Ursprünge (`unknown-preserved`).
  - Passiver, verhaltensneutraler `HTMLMediaElement.prototype.pause()`-Aufrufer-Observer im bestehenden Copy/Paste-Debug-Log (`callerAttribution` mit redigiertem Stack).
  - Schutz gegen konkurrierende interne Recovery-Schleifen.
- **Doppel-Ausführungsschutz:** Wenn `v2.0.2` zuerst startet, erkennt die Beta die laufende Instanz und bricht sauber ab. *(Wichtige Einschränkung: Die bereits veröffentlichte `v2.0.2` besitzt keinen eigenen Konfliktschutz und würde bei Startreihenfolge „Beta zuerst → `2.0.2` danach“ Hooks/Bridge überschreiben — daher `v2.0.2` vor dem Aktivieren der Beta unbedingt deaktivieren!)*
- **Erweiterte Datenschutz-Redigierung:** Redigiert neben Tokens, Cookies, Headern, Tracking-IDs und signierten URLs zusätzlich **IPv4/IPv6-Adressen**, **lokale Benutzerpfade** (`C:\Users\...`, `/Users/...`, `/home/...`), **Extension-IDs** in Call-Stacks sowie **E-Mail-Adressen**.

---

## Bekannte Probleme (offene P0-Blocker dieser Beta)

- Durchkommende **Pre-Roll-** und **Mid-Roll-Werbung** (u. a. nach Seitenrefresh) ist im realen Twitch-Betrieb noch nicht abschließend als behoben bestätigt (`P05-23` bleibt offen).
- **Commercial-Break-Fenster**, **Seitenplayer-Werbung** (Hauptstream im Seitenplayer oder Werbung im Seitenplayer) und einzelne Werbeeinblendungen können weiterhin auftreten.
- **Verzögerte automatische Pausen (~28,5 s nach Werbeende)** und wiederholte `pause()`-Aufrufe sind live noch nicht ursächlich geklärt — genau dafür enthält diese Beta die passive `callerAttribution`-Diagnose.
- **Buffering / Wiedergabeunterbrechungen** während Werbeepisoden oder beim Rückwechsel zur Originalqualität sind weiterhin möglich.
- **Headless-Firefox-Einschränkung:** Automatisierte Live-Prüfungen in Firefox wurden durch Consent-Abfragen blockiert; natives Vollbild (`requestFullscreen()`) wurde bislang nicht automatisiert getestet.
- **Mobile Browser (insb. Quetta):** Praxistests stehen im Rahmen dieser Diagnose-Beta noch aus.

---

## Datenschutz & Transparenz

- **Keine automatische Telemetrie:** Es werden keinerlei Logs, Nutzungsdaten oder Fehlerberichte automatisch versendet.
- **Ausschließliches Copy/Paste-Logging:** Logs werden nur dann geteilt, wenn du selbst auf **`Debug-Logs kopieren`** klickst und sie manuell in einen Fehlerbericht einfügst.
- **Best-Effort-Redigierung:** Bitte überfliege kopierte Logs vor dem Teilen dennoch kurz auf unbeabsichtigte private Angaben. Heuristische Redigierung reduziert Risiken erheblich, kann aber nicht jedes denkbare Format zu 100 % garantieren.

---

## Installationsanleitung (getrennt von `2.0.2`)

1. Öffne deinen Userscript-Manager (**Tampermonkey** oder **Violentmonkey**).
2. **Deaktiviere die reguläre Version `Twitch Adblock` (`2.0.2`)** *(wichtig: beide Versionen dürfen nicht gleichzeitig laufen!)*.
3. Installiere `twitch-adblock-beta.user.js` als separates Script **`Twitch Adblock (Beta - Diagnostics)`** (`2.1.0-beta.1`).
4. Lade Twitch neu (`Ctrl+Shift+R` / `Cmd+Shift+R`).
5. *(Optional für bessere Diagnose)* Aktiviere im Kontrollzentrum **`Debug Logging`**, wenn du einen Fehler reproduzierst.

## Rückkehr zur regulären Version `2.0.2`

1. Deaktiviere oder entferne **`Twitch Adblock (Beta - Diagnostics)`** (`2.1.0-beta.1`) im Userscript-Manager.
2. Aktiviere deine bestehende reguläre Version **`Twitch Adblock` (`2.0.2`)** wieder *(deine regulären Einstellungen bleiben in ihrem eigenen Speicherbereich unverändert erhalten)*.
3. Lade Twitch neu.

---

## Fehlerberichte einreichen

1. Reproduziere das Problem und klicke möglichst **unmittelbar danach** im Panel auf **`Debug-Logs kopieren`**.
2. Nutze die standardisierte Vorlage **[BUG_REPORT_TEMPLATE.md](./BUG_REPORT_TEMPLATE.md)** und füge den kopierten Log-Block dort unverändert ein.
3. Reiche den Bericht im offiziellen Issue-Tracker ein *(erst nach Freigabe des endgültigen Veröffentlichungsortes durch den Product Owner)*.
