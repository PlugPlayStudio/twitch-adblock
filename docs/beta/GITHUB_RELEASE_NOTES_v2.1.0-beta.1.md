# Twitch Adblock `v2.1.0-beta.1` – Public Diagnostic Beta

> **Experimental Pre-Release / Public Diagnostic Beta**  
> This release exists solely to gather sanitized real-world diagnostic reports across browsers, devices (including mobile browsers such as **Quetta**), userscript managers, and Twitch ad scenarios.  
> **Regular stable version `v2.0.2` remains completely unchanged.** Regular users are **never** automatically migrated to this Beta.

> ### Mandatory Quick Checklist for Beta Testers
> 1. **Disable regular `Twitch Adblock` (`v2.0.2`) BEFORE installing or enabling this Beta** — never run both at the same time (already-released `v2.0.2` has no conflict guard of its own).
> 2. **Enable `Debug Logging`** inside the Control Center **before** testing if it is currently disabled.
> 3. **Click `Copy Debug Logs` immediately** whenever an ad slips through, a side player appears, buffering happens, or the stream pauses/freezes.
> 4. **Review the copied logs for any sensitive information** before posting (redaction is best-effort defense-in-depth).
> 5. **Submit the report via GitHub Issues** using the [Diagnostic Beta Bug Report (`v2.1.0-beta.1`)](https://github.com/PlugPlayStudio/twitch-adblock/issues/new?template=beta-bug-report.yml) template *(do not open a public issue for security vulnerabilities — use [GitHub Security Advisories](https://github.com/PlugPlayStudio/twitch-adblock/security/advisories/new))*.
> 6. **Expect known issues:** This experimental Beta is **not** a finished release and still has open P0 playback/adblock issues listed below.

---

## Artifacts & SHA-256 Checksums

| File | Purpose | Size | SHA-256 |
| :--- | :--- | ---: | :--- |
| `twitch-adblock-beta.user.js` | Separate Beta userscript (`@version 2.1.0-beta.1`) | `640790` bytes | `8823AEBE248CF58670732F62340CFE38BE5895360EF99658EA5560BF9C81238C` |
| `twitch-adblock-beta.meta.js` | Separate Beta update metadata | `869` bytes | `863CDC158E6D6BE18E9BED8275FE397D3BB82FFE76ACE46E59A394FF74C55352` |
| `SHA256SUMS.txt` | Verifiable checksum manifest | — | Verify against attached release asset |

- **Build ID:** `1a5198314bbbfc1b`
- **Userscript Name:** `Twitch Adblock (Beta - Diagnostics)`
- **Separate Namespace:** `https://github.com/PlugPlayStudio/twitch-adblock/beta`
- **Permanent Beta Update Channel (`beta` branch):**
  - `@updateURL`: `https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.meta.js`
  - `@downloadURL`: `https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js`

---

## What's New vs. `v2.0.2`

- **Liquid Glass UI 2.0 & Personalization:** Shadow DOM Control Center with HEX/RGB/preset accent colors, live preview, Performance Mode, Reduced Motion, responsive layout, and theater-mode compatibility.
- **Stream Continuity & Multi-Player Hardening:** Improved `#EXT-X-MAP` matching for tokenized `*.ttvnw.net` init segments, same-codec refresh pre-roll fallback with quality restoration, context-scoped reacquire cooldowns, LL-HLS 16-segment ad-phase GAP fallback handling, and isolated main/side (`pbp-side`) player `MediaContext` tracking.
- **Honest Status Indicators:** Stops reporting `Idle` / `Live Playlist Restored` while ad playback remains active in a main or side player (`Ad Slot Gap`, `Side-Player Ad Active`).
- **Expanded Manual Pause Protection:** Respects global media keys, `navigator.mediaSession`, Picture-in-Picture, fullscreen, theater mode, background tabs, and unknown pause origins (`unknown-preserved`).
- **Passive Pause Attribution Diagnostics:** Logs redacted `HTMLMediaElement.prototype.pause()` / `MediaSession` caller stacks (`callerAttribution`) inside the existing manual **Copy Debug Logs** output without altering playback behavior.
- **Duplicate-Instance Startup Guard:** Aborts Beta initialization cleanly with a warning if another instance (e.g., `v2.0.2`) is already active.
- **Enhanced Privacy Redaction:** Scrubs IPv4, IPv6, local user paths (`C:\Users\...`, `/Users/...`, `/home/...`), browser extension IDs, and email addresses in addition to tokens, cookies, headers, tracking IDs, and signed URLs.

---

## Known Open Issues

- **Pre-Roll & Mid-Roll Ads:** Ads (including immediately after page refresh) can still slip through in live Twitch sessions.
- **Commercial Break & Side Player:** Commercial Break windows, side-player ads (main stream moved to side player OR ad inside side player), and overlays may still occur.
- **Delayed Post-Ad Pauses (~28.5 s) & Auto-Pause Loops:** Not yet root-caused in live Twitch traffic — please paste **Copy Debug Logs** right after it happens so we can inspect `callerAttribution`.
- **Buffering / Quality Restore:** Temporary interruptions during ad transitions or quality restoration remain possible.
- **Mobile & Firefox Headless:** Automated Firefox live tests were blocked by consent prompts; native `requestFullscreen()` was not automated. Mobile browsers (especially **Quetta**) need community field testing.
- **Startup Order with `v2.0.2`:** Already-released `v2.0.2` has no built-in conflict guard. **Disable `v2.0.2` first** before enabling `2.1.0-beta.1` — never run both simultaneously.

---

## Privacy & Zero Telemetry

- **No automatic telemetry or remote log uploads.**
- Debug logs are collected **only** when you click **Copy Debug Logs** and manually paste them into a GitHub issue.
- Redaction is heuristic best-effort defense-in-depth — always quickly inspect pasted logs before submitting.

---

## Installation (Separate from `v2.0.2`)

1. Open **Tampermonkey** or **Violentmonkey**.
2. **Disable regular `Twitch Adblock` (`v2.0.2`)** *(mandatory — do not run both at the same time)*.
3. Install **`twitch-adblock-beta.user.js`** (`Twitch Adblock (Beta - Diagnostics)`, `2.1.0-beta.1`) from the permanent Beta channel or the attached release asset.
4. Reload Twitch (`Ctrl+Shift+R` / `Cmd+Shift+R`).
5. *(Recommended for diagnostics)* Enable **Debug Logging** in the Control Center when reproducing an issue.

## Rollback to Stable `v2.0.2`

1. Disable or remove **`Twitch Adblock (Beta - Diagnostics)`** (`2.1.0-beta.1`).
2. Re-enable your existing **`Twitch Adblock` (`v2.0.2`)** — its settings remain preserved in its own storage namespace.
3. Reload Twitch.

## Submitting Bug Reports

Please use the **[Diagnostic Beta Bug Report (`v2.1.0-beta.1`)](https://github.com/PlugPlayStudio/twitch-adblock/issues/new?template=beta-bug-report.yml)** template and attach your redacted **Copy Debug Logs** output (and optional screenshot).
