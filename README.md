# Nivora Pulse – Browser Monitor

Chrome/Edge (Manifest V3) extension that measures time spent on websites and hands it to a local Windows app
(SQLite). Domain-only by default, user-controlled, nothing leaves the PC.

```
extension/   MV3 extension, plain JS (ES modules), zero runtime dependencies
windows/     .NET 10: Contracts (wire models + framing), NativeHost (stdio<->pipe relay),
             Receiver (named-pipe server + SQLite; console or Windows service), Tests (xUnit)
install/     install.ps1 / uninstall.ps1 (Windows service, auto-start; run elevated)
schema/      event.schema.json
tools/       gen-key.mjs, make-icons.mjs, smoke-test.mjs
docs/        ARCHITECTURE.md  INSTALL.md  TESTING.md
```

Quick start: see [docs/INSTALL.md](docs/INSTALL.md). Run all tests: see [docs/TESTING.md](docs/TESTING.md).
