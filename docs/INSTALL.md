# Setup and installation

Requirements: Windows 10/11, Chrome or Edge ≥ 116, .NET SDK 10 (to build), Node 20+ (tests only).

## 1. Install the Windows side
```powershell
.\install\install.ps1
```
Publishes the native host and the receiver to `%LOCALAPPDATA%\NivoraPulse`, writes the host manifest
(`allowed_origins` = this extension's ID only) and registers it under HKCU for Chrome and Edge. No admin rights.

Start the receiver and leave it running:
```powershell
& "$env:LOCALAPPDATA\NivoraPulse\receiver\NivoraPulse.Receiver.exe" --allow-extension afcdfhjmmcmkkdhcdlfmbbffiolkgeke
```
Data is stored in `%LOCALAPPDATA%\NivoraPulse\pulse.db` (override with `--db`).

## 2. Load the extension
1. Chrome: `chrome://extensions` · Edge: `edge://extensions`
2. Enable **Developer mode** → **Load unpacked** → select the `extension` folder.
3. The extension ID must be `afcdfhjmmcmkkdhcdlfmbbffiolkgeke` (pinned by the `key` in `manifest.json`).
   Different ID? Re-run `install.ps1 -ExtensionId <id>` and restart the receiver with `--allow-extension <id>`.
4. Open the extension's Settings → **Test connection** should say "Connected".

Do this once per browser (Chrome and Edge each get their own instance ID; both feed the same database).

## 3. See the data
Click the toolbar icon → **Dashboard** (or Settings → "Open the activity dashboard"): totals, a per-hour / per-day chart,
top sites, 1/7/30/90-day ranges, CSV export and deletion (per site, per period, or everything; this removes only the extension's local statistics, not events already stored by the Windows app). It reads the extension's own local data (last 90 days), so it works even
when the Windows app is not running.

### Categories and focus score
Every site gets a category (Work, Learning, Social, Entertainment, Other) from a built-in list; unknown sites are "Other".
Change a site's category with the dropdown in the **Top sites** table. The change applies to all history immediately, subdomains
follow their parent domain, and picking the built-in category again removes your override.
**Focus score** (0–100) = share of time in Work and Learning, with Other counting half and Social/Entertainment zero.
70+ is "Focused", 40–69 "Mixed", below 40 "Distracted".

### Daily goals
**Today's goals** on the dashboard: a *limit* ("at most 45 min on youtube.com", "at most 30 min of Social") or a *target*
("at least 4 h of Work"). Progress is shown on the dashboard and in the popup. For limits the toolbar badge turns **amber at 80%**
and **red at 100%** (hover it for details). Tick **Notify me…** for a desktop notification at 80%, at 100%, or when a target is met;
each is shown at most once per goal per day. Notifications use an optional browser permission that is requested only when you tick
that box; nothing else changes if you decline. Alerts are not raised while tracking is paused or off.

The Windows app keeps the full history in SQLite. For ad-hoc queries from a console:
```powershell
& "$env:LOCALAPPDATA\NivoraPulse\receiver\NivoraPulse.Receiver.exe" report            # all days
& "$env:LOCALAPPDATA\NivoraPulse\receiver\NivoraPulse.Receiver.exe" report --day 2026-12-12
```
or query SQLite directly: `SELECT * FROM v_site_usage;`

## Uninstall
`.\install\uninstall.ps1 -RemoveFiles` and remove the extension from the browser.

## Publishing to stores
`tools/gen-key.mjs` creates a dev key. For the Chrome Web Store / Edge Add-ons the store assigns its own ID:
remove `key` from `manifest.json` and install with `-ExtensionId <store id>`.
