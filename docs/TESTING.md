# Testing strategy

| Layer | Command | What it proves |
|---|---|---|
| Extension unit + scenario (89 tests) | `cd extension; npm test` | engine, privacy filter, outbox, dispatcher, transport, tracker against a fake browser with a manual clock |
| .NET (23 tests) | `cd windows; dotnet test` | framing, validation, dedupe, ordering, gaps, SQLite persistence, usage view, named pipe + origin allow-list |
| End-to-end smoke (+ `--layout` mode for the service setup) | see below | real NativeHost.exe + Receiver.exe + SQLite over Chrome's stdio framing |

```powershell
cd windows; dotnet build -c Release; cd ..
node tools/smoke-test.mjs windows\NivoraPulse.Receiver\bin\Release\net10.0\NivoraPulse.Receiver.exe windows\NivoraPulse.NativeHost\bin\Release\net10.0\NivoraPulse.NativeHost.exe
```

Service-style check (production host, ACL pipe, default pipe name, a fake process squatting on the pipe name is refused):
```powershell
dotnet publish windows\NivoraPulse.NativeHost -c Release -o $env:TEMP\pulse\host
dotnet publish windows\NivoraPulse.Receiver   -c Release -o $env:TEMP\pulse\receiver
node tools/smoke-test.mjs --layout $env:TEMP\pulse
```
(stop the real service first if it is installed, the test uses the default pipe name). Installing the real service needs an elevated shell and is checked manually:
`.\install\install.ps1`, reboot, `Get-Service NivoraPulseReceiver` shows *Running* before anyone logs in, extension → Test connection = Connected.

## Requirement → test map (extension/tests/tracker.test.js unless noted)
| Scenario | Test |
|---|---|
| Switching between tabs | "switching between multiple tabs…", "background tabs are never counted…" |
| Switching windows | "switching between browser windows…" |
| Opening/closing tabs | "closing the active tab…", "closing the last tab…" |
| Navigating in a tab | "navigating within a tab…", "full-URL mode…" |
| Browser loses focus | "browser losing focus…", "minimized window…" |
| Idle / lock / resume | "system idle…", "screen lock…", "extension reload while idle…" |
| Sleep | "system sleep…" |
| Browser restart / crash | "browser restart / crash…" |
| Extension (service worker) restart | "service-worker restart…" |
| Local app disconnection | "local app unavailable…", "bounded buffer…"; outbox-dispatcher.test.js; PipeServerTests (reconnect) |
| Accurate time | "accurate time calculation…" (midnight split), engine.test.js (no overlap, no negative time) |
| Multiple browser instances | "multiple browser instances…"; ReceiverTests "independent sequences" |
| Duplicates / out-of-order | ReceiverTests (retransmit, reorder, hole), outbox-dispatcher "lost ack" |
| Dashboard data + deletion | dashboard.test.js (hourly/daily split, live segment, CSV safety, 90-day retention, delete site/period/all, no resurrection of the open visit) |
| Categories, focus score, goals, alerts | categories-goals.test.js (specific-suffix matching, overrides, score weights, goal states at 80/100%, alert once per day, badge colours, permission denied, paused, deletion) |
| Privacy | pause/disabled/excluded/incognito/restricted/whitelisted-fields tests; domain.test.js; ReceiverTests URL stripping |

## Manual checklist (needs a real browser)
1. Load the extension in Chrome **and** Edge; Settings → Test connection = Connected.
2. Switch tabs/windows for a minute; `Receiver report` shows plausible per-domain time.
3. Alt-tab away for 2 minutes: popup status "Waiting", no time added.
4. Lock the screen (Win+L) for 2 minutes, unlock: no time added for the locked period.
5. Stop the receiver, browse 2 minutes, restart it: events arrive; no gaps (`SELECT * FROM gaps` empty).
6. Chrome `chrome://serviceworker-internals`/extensions page → "Stop" the worker; keep browsing; tracking continues.
7. Kill the browser from Task Manager, reopen: the previous session ends within ~30 s of the kill (ESTIMATED).
8. Add a domain to Excluded; visit it: no events for it, session ends.
9. Open an incognito window (extension is not allowed there): nothing recorded.
