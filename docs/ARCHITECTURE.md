# Architecture

```
 Browser (per profile)                                          Windows user session
┌───────────────────────────────────────────┐   stdio, length-prefixed JSON  ┌────────────────────┐  named pipe (CurrentUserOnly)  ┌──────────────────────────┐
│ MV3 service worker                        │ ─────────────────────────────▶ │ NivoraPulse.       │ ─────────────────────────────▶ │ NivoraPulse.Receiver     │
│  background/index.js  (wiring only)       │ ◀───────────────────────────── │ NativeHost.exe     │ ◀───────────────────────────── │  PipeServer              │
│  core/tracker.js      (orchestrator)      │      hello/welcome, batch/ack  │ (relay, no logic)  │   + host-hello {origin}        │  RequestHandler          │
│  core/session-engine  (pure state machine)│                                └────────────────────┘                                │  EventValidator          │
│  core/outbox          (persistent queue)  │                                                                                      │  EventStore → pulse.db   │
│  core/dispatcher      (retry/backoff)     │                                                                                      └──────────────────────────┘
│  transport/           (NativeMessaging)   │
│ popup / options pages                     │
└───────────────────────────────────────────┘
```

## Running as a Windows service
`NivoraPulse.Receiver.exe` is a .NET generic host (`AddWindowsService`): the same binary runs in a console or as the service
`NivoraPulseReceiver` (Delayed Automatic start, virtual account, restart on failure; logs to `%ProgramData%\NivoraPulse\logs`).
Because the service account differs from the browser user, the pipe cannot use "current user only"; instead:
* **Pipe ACL**: SYSTEM, the service's own account (needed to create further pipe instances) and the `--allow-user` SIDs; **network logons denied**; never Everyone/Users.
* **First-instance flag**: if another process already owns the pipe name the service fails to start (and logs it) rather than receiving data.
* **Host verifies the server**: the native host (client) asks Windows which process serves the pipe (`GetNamedPipeServerProcessId`) and only talks
  to the process the Service Control Manager reports as hosting the running `NivoraPulseReceiver` service (standard users cannot open service
  processes, so an image-path check is impossible; only an administrator can create or change that service); the client connects with the *Anonymous* impersonation level so the server can never act as the user.
* **Binaries in Program Files** (admin-writable only) and **data in ProgramData with a locked ACL** – a service runs the programs with its own rights,
  so user-writable install folders would be a privilege-escalation hole.
* Defence in depth on top: the receiver still checks the extension origin the browser handed to the host.
The multi-user case (several allowed users) writes into one database; events carry per-browser-instance IDs but not a Windows user, so use separate installs if that separation matters.

## Why Native Messaging (not localhost HTTP)
The browser itself enforces who may talk to the host (`allowed_origins` = our extension ID), there is no open port for other
local processes or web pages to probe, and the OS identity of the pipe is restricted to the current user. The receiver adds a
second check on the origin the browser passed to the host. Localhost HTTP would need a shared secret, CORS/Host-header hardening
and port management. The `NativeMessagingTransport` sits behind a 3-method contract (`open/send/close`), so another transport can be
added without touching tracking logic.

## Tracking model
Every notification (tab activated/updated/removed, window focus, idle, 30 s heartbeat, settings change) only means *"re-check"*.
The tracker asks the browser for ground truth (last-focused window → focused? minimized? → its active tab → URL), reduces it to a
**target** `{tabId, windowId, domain, url?}` or `null`, and feeds it to the pure `SessionEngine`, which emits events and closed segments.
All work is serialized on one promise chain.

* **Segment** = continuous time on one tab+page. **Session** = continuous foreground browser use (survives tab switches/closes).
* Durations are `end − start` timestamps. No timers tick; the heartbeat only refreshes `lastSeenAt`.
* `OBSERVED` = both edges seen. `ESTIMATED` = an edge was inferred: idle back-dating (`idle` fires after the threshold), recovery after
  worker death / browser crash / sleep (closed at `lastSeenAt`, so at most one heartbeat (30 s) of error), or an unwitnessed change.
* Unobserved time is never added: a gap > 75 s closes the open segment at `lastSeenAt` and starts fresh.
* Restart detection: `chrome.storage.session` survives worker restarts but not browser restart/extension reload; a missing marker forces
  the previous run's open segment to close as `ESTIMATED, browser_restart` (tab IDs are reused after restart, so IDs cannot prove continuity).

## Delivery guarantees
At-least-once from the extension, exactly-once effect at the receiver, in logical order per browser instance.
* Every event gets a per-instance gap-free `seq` and a UUID `eventId` inside the outbox (one storage key per event; survives worker kills).
* `Dispatcher` sends bounded batches oldest-first; an event leaves the outbox only after the receiver acks it. Backoff 2 s → 5 min.
* Receiver: de-duplicates on `(instance_id, seq)` and `event_id`, sorts the batch, stores only the contiguous prefix, stops at a hole
  (sender retransmits), and acks `lastSeq`. The `hello` reply also returns `lastSeq`, healing "stored but ack lost".
* Outbox cap 5 000 events: oldest are dropped, `baseSeq` tells the receiver, which records the loss in `gaps` rather than stalling.
* Different browsers are different instances with independent sequences. The OS gives focus to one window at a time, so foreground
  intervals from Chrome and Edge do not overlap except for a few ms around a switch.

## Permissions (and why)
`tabs` (read active tab URL → domain), `idle` (idle/lock state), `storage` (settings, outbox, state), `alarms` (30 s heartbeat; MV3 workers
cannot hold timers), `nativeMessaging` (local app). Optional: `notifications` (only requested when the user turns goal notifications on). **No** host permissions, content scripts, cookies, webRequest, history or `<all_urls>`;
`incognito: "not_allowed"`. Because `tabs` is needed for even the domain, full-URL recording is gated by a setting (with confirmation), not by a
separate browser permission prompt.

## Manifest V3 limitations & honest accuracy limits
* The service worker is killed after ~30 s idle; in-memory state is not trusted. State is persisted after every transition.
* There is **no browser-shutdown event**. Shutdown/crash is inferred on next start from `lastSeenAt` (≤ 30 s error, flagged ESTIMATED).
* `chrome.idle` is system-wide input idle (≥ 15 s granularity), not "attention": reading or watching video without input is classed idle after
  the threshold (default 60 s, configurable). There is no per-page signal without content scripts, which we deliberately do not use.
  One exception: a visible tab in the focused window that is *playing audio* (`tab.audible`) or any fullscreen browser window keeps counting while the user is input-idle, so video and
  music are not cut off. Silent reading without input is still treated as idle; raise the idle threshold in Settings if that undercounts for you.
* Focus: `onFocusChanged(NONE)` fires when any non-browser window (or DevTools) takes focus, and can fire transiently while moving between
  two browser windows; both are handled, but a transient may split one visit into two adjacent segments.
* Sleep may not produce an idle event. It is detected on resume by the heartbeat gap; the segment is closed at the last heartbeat before
  sleep (≤ 30 s of pre-sleep time may be missing or over-counted, flagged ESTIMATED) and the sleep itself is never counted.
* Restricted pages (`chrome://`, `edge://`, Web Store, `file:`, extension pages) are not trackable and count as "not tracking".
* `www.example.com` and `example.com` are different domains (not merged).
* Time is attributed per local day in the extension's popup stats (split at midnight); the receiver's `v_site_usage` attributes a visit to the day it **ended**.
* Brave/Opera/Vivaldi load the same extension but are labelled "Chrome".

## Privacy summary
Default domain-only. Never collected: titles, page content, form data, cookies, tokens, passwords, query strings, fragments, credentials in URLs;
path segments that look like tokens/UUIDs are redacted in URL mode. Incognito is never tracked (manifest + code check). Visible: toolbar badge
(ON / II / OFF), popup, pause button, exclusion list. No network access: the extension has no host permissions and talks only to the local host;
the receiver binds no TCP port.
