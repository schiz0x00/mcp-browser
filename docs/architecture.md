# Architecture

`mcp-browser` exposes headless-browser automation to an MCP client (Claude
Code) over HTTP by default, or over stdio when started that way. In the
bundled deployment the same server image runs twice, each instance paired
with a different browser backend over the Chrome DevTools Protocol (CDP):
one generic, one built for stealth. A single Caddy reverse proxy terminates
TLS and is the only thing reachable from outside the host. The diagram below
shows that deployed HTTP shape; the stdio shape is described under
[stdio transport](#stdio-transport).

```mermaid
flowchart LR
    CC["Claude Code"]
    subgraph VPS [VPS]
        direction LR
        CADDY["Caddy<br/>auto-HTTPS"]
        A["mcp-browser"]
        B["mcp-cloak"]
        O["Obscura<br/>generic"]
        CB["CloakBrowser<br/>stealth"]
        CADDY -->|"/mcp-a"| A
        CADDY -->|"/mcp-b"| B
        A -->|CDP| O
        B -->|CDP| CB
    end
    CC -->|"HTTPS · x-api-key"| CADDY
```

(Reproduced from the top-level [README](../README.md#architecture).)

## Components

**Caddy.** Auto-provisions and renews the TLS cert for `DOMAIN` via Let's
Encrypt (`ACME_EMAIL`). Routes `/mcp-a/*` to the `mcp-browser` service and
`/mcp-b/*` to `mcp-cloak`. It is the only component with a published port;
both MCP services and both browser backends sit on the compose-internal
network only. It overwrites (rather than appends to) `X-Forwarded-For` with
the real connecting peer, which is what makes the app's `TRUST_PROXY=true`
in compose sound, and it answers `404` for `/metrics` publicly — the app
serves that endpoint unauthenticated, meant for a scraper on the internal
network. In compose, Caddy also starts only after both MCP services report
healthy.

**mcp-browser service.** The Node/Express/MCP application in `src/`,
launched through `src/cli.ts` (also `--config`, `--print-config`,
`--validate-config`, `--stdio`, `--version`, `--help`). Configuration is
parsed and validated once in `src/config.ts` at startup. `src/server.ts`
owns the HTTP app (`boot`) and the stdio entrypoint (`bootStdio`): API-key
auth, per-IP rate limiting, the MCP transports, session lifecycle, and the
`/live`, `/ready`, `/health`, and `/metrics` endpoints. `src/tools.ts`
(`buildServer`) registers every MCP tool — 56 by default, 63 with both the
`evaluate` and cookie gates on, 67 when persisted profiles are also enabled
(`ALLOW_COOKIES` + `PROFILE_DIR`) — plus six MCP prompts (`src/prompts.ts`)
and the MCP resources described below, on one `McpServer` per session.
`src/browser.ts` owns the CDP connection, the request guard, and the
per-session browser state. Logging is structured JSON via pino
(`src/logger.ts`), metrics are hand-rolled Prometheus text
(`src/metrics.ts`), and tracing is optional (`src/otel.ts`). Deployed twice
under different compose service names (`mcp-browser` / browser-a,
`mcp-cloak` / browser-b) from the *same image* — the two instances differ
in the `CDP_URL` they're given (and the internal port each listens on).

**Browser backends.** [Obscura](https://github.com/h4ckf0r0day/obscura)
(generic headless Chrome) and
[CloakBrowser](https://github.com/CloakHQ/CloakBrowser) (stealth /
anti-detection fingerprinting), pulled as `OBSCURA_IMAGE` /
`CLOAKBROWSER_IMAGE`. Each exposes a CDP endpoint that only the paired
mcp-browser instance talks to. The project has been run end to end against
real Chromium; it has not been verified against these two third-party
images — their healthcheck paths, writable paths, and whether stealth
fingerprinting survives a fresh `BrowserContext` remain unverified.

**CDP (Chrome DevTools Protocol).** The wire protocol between mcp-browser
and its backend. `playwright-core`'s `chromium.connectOverCDP` (called from
`connect` in `src/browser.ts`) opens one shared `Browser` connection per
process (`getBrowser` in `src/browser.ts`, behind the `connectPromise`
mutex so concurrent callers cannot race a double-connect), reused across
every MCP session on that instance.

## Session model

Every MCP session gets its own Playwright `BrowserContext` — never shared
with another session (`BrowserSession.create` and `createSession` in
`src/browser.ts`). A session owns one or more tabs (`MAX_TABS`, default
20): tools without a `tabId` argument act on the active tab (`new_tab`,
`list_tabs`, `switch_tab`, and `close_tab` in `src/tools.ts` manage them),
and pages the site itself opens — popups from `target="_blank"` or
`window.open` — are adopted as tabs of the same session rather than given
a new context. (One bounded exception: while a `load_state` restore
seeds origins, arriving pages are parked — capped at `MAX_TABS` + 8,
excess closed — and adopted under the real `MAX_TABS` check when the
restore ends, because the restore's own seed page cannot be told from a
popup mid-seed.) Each tab carries its own traffic log, browser-console
buffer, snapshot refs, dialog log, and emulation overrides.

Snapshot refs resolve through Playwright's `aria-ref` selector engine
(`resolveRef` in `src/browser.ts`) to the exact element, including inside
iframes. Refs are issued by the tab's most recent `snapshot` call and are
invalidated by most mutations of that tab (`invalidateSnapshot` in
`src/browser.ts`) and by a navigation in ANY frame of the tab (a swapped
iframe alone makes its refs stale); the exceptions that leave refs valid
are the tools that only change session/UI state — `hover_ref`, `scroll`,
`set_network_conditions`, `set_dialog_handler`, `clear_traffic`,
`set_cookies`, `load_state`/`load_profile`, `save_profile`/`delete_profile`,
request-rule changes, `crawl` (its temporary tab), tab switches, and the
read-only tools. A stale or never-issued ref is rejected rather than
resolved against a page that has moved on. Each tab also keeps its last
snapshot text and URL (bounded by `MAX_RESPONSE_BYTES`) as the baseline
for `snapshot`'s `diff: true` mode — the diff itself is a pure LCS over
ref-masked lines in `src/insight.ts`, and the text survives invalidation
because a diff is taken right after the mutation that invalidated the
refs. The diff falls back to the full snapshot when there is no previous
snapshot, the URL changed, either snapshot was truncated, or the diff
would not be smaller.

JavaScript dialogs (`alert`/`confirm`/`prompt`/`beforeunload`) are answered
automatically on every tab — popups and recreated pages included, via the
same `attachListeners` hook — under the session's dialog policy (dismiss by
default, `beforeunload` always accepted; see `set_dialog_handler` in
`src/tools.ts`) and recorded in the tab's bounded dialog log for
`get_dialogs`. Per-tab emulation overrides (`emulate`) are stored on the
tab's `PageEntry` and re-applied in `recreatePage`, so an
evaluate-timeout reset does not silently drop them; the emulated media
features are also put back after each main-frame navigation, because the
browser drops the emulated media type on navigation while keeping the
features. The pure policy/state decisions behind both live in
`src/analysis.ts`. Per-tab network/CPU throttling (`set_network_conditions`)
follows the same pattern — stored on the tab, applied over the same kept
CDP session, re-applied on recreation — except that it does not
invalidate snapshot refs. Session-wide request rules
(`add_request_rule`, max 50) are the exception to per-tab state: each is
a context-level route that applies to every tab (see
[Request guard](#request-guard)).

Downloads triggered from a tab are saved to a per-session temp directory
that sits alongside the session's tabs (`installDownloadHandler` in
`src/browser.ts`). At most `MAX_DOWNLOADS` files (default 20) are kept per
session, oldest deleted first, and a file over `MAX_DOWNLOAD_BYTES`
(default 10 MB) is discarded instead of being returned by `download_file`.
In compose that temp directory is `tmpfs` capped at 128 MB, so download
storage is bounded by RAM rather than by the host disk.

Sessions are created lazily, on the first tool call for a given session id
(`getSession` in `src/browser.ts`), behind a per-session-id promise mutex
so two concurrent tool calls for a brand-new session can't race into two
separate contexts. If the shared `Browser` connection has dropped since a
session's context was opened, that context is dead. A session is bound to
the `Browser` object it was created on: `getSession` keeps it only while
that same connection is still the shared one and still connected, and
otherwise opens a fresh context — after a backend restart the session's
tabs, cookies, logs, downloads and refs are gone, not carried over.

Sessions are torn down on: transport close (`transport.onclose` →
`closeSession` in `src/server.ts` and `src/browser.ts`), idle-TTL expiry
(HTTP mode only: `SESSION_TTL_MS`, default 30 minutes, reaped every 60s
by the timer in `boot` in `src/server.ts`; a session with a request in
flight or an open SSE stream is never reaped as idle — `sweepIdle`; the
stdio session lives for the life of the spawned process instead), or
process shutdown (`shutdown` in
`src/browser.ts`, driven by `onShutdownSignal` in `src/server.ts`). New
session creation is refused once `MAX_SESSIONS` (default 50) concurrent
sessions exist — the `POST /mcp` handler answers `503`.

## Crawl, profiles and the session log

`crawl` (`BrowserSession.crawlSite` in `src/browser.ts`) runs a bounded
breadth-first crawl in its own temporary tab: registered like any tab (so
it counts against `MAX_TABS` and is closed in a `finally`), never made
active, and never invalidating the caller's refs. Every load — pages and
per-origin `robots.txt` alike — goes through `assertUrlAllowed` plus the
guarded `gotoGuarded` navigation; there is no Node-side fetching. The
pure planning (URL normalization, the FIFO frontier with
duplicate/offsite/filtered decisions and a cap on retained URL bytes,
robots parsing and longest-match Allow/Disallow — matched with a linear
literal-segment matcher, never a `RegExp` compiled from the crawled
origin's input, Crawl-delay capping) lives in `src/crawl.ts`. A start-page
redirect only rebases the frontier's origin/site basis within the same
host (or site, with `sameOrigin: false`); a cross-host redirect target
is never adopted, so its links judge offsite. Page
scripts execute on every visited page exactly as with `navigate`. The
crawl caps every load and extraction (including metadata and link
collection) at the time remaining in its budget, sends MCP progress
notifications when the caller supplied a progress token (through
`run_steps` there is no token, so none are sent), stops promptly on the
call's abort signal (which closes the temporary page, interrupting an
in-flight load) or session close, and stops before a page would push
the pretty-printed result over `MAX_RESPONSE_BYTES`
(`stoppedBy: "responseSize"`, JSON always valid).

Persisted profiles (`save_profile` / `load_profile` / `list_profiles` /
`delete_profile`, `src/profiles.ts`) are named storage states kept as
files under `PROFILE_DIR` — credentials at rest, plaintext, written
atomically (temp file + rename) at mode `0600` in a `0700` directory,
count- and size-capped, with strict name validation and a refusal to
follow a symlink at a profile path. They are registered only with
`ALLOW_COOKIES` *and* `PROFILE_DIR`, work identically over stdio, and
their contents never pass through the model: load restores through the
same validated `loadState` path as `load_state`, and list returns
metadata and counts only.

Every session also keeps a bounded, in-memory activity log
(`MAX_SESSION_LOG_ENTRIES`, `src/session-log.ts`): the `registerTool`
wrapper records each dispatched call once a session exists (including
each `run_steps` step, plus the `run_steps` call itself; steps rejected
before dispatch are recorded from the `run_steps` catch path when a
session already exists, while schema-invalid direct calls and
pre-session failures may be absent) with a redacted argument summary —
URLs through `redactUrl`, strings truncated, secret-bearing values
never recorded.
`get_session_log` reads it back; it is dropped when the session closes
and is not an audit trail (see
[threat-model.md](threat-model.md#threats-and-mitigations)).

## HTTP transport

MCP's Streamable HTTP transport (`StreamableHTTPServerTransport` from
`@modelcontextprotocol/sdk`), one instance per session, keyed by the
`mcp-session-id` header. The `POST /mcp` handler in `src/server.ts` is
deliberately explicit about session state:

- **`POST /mcp` with a live `mcp-session-id`** — the existing transport is
  reused and its activity is refreshed.
- **`POST /mcp` with an unknown `mcp-session-id`** — `404`, so a
  spec-following client learns its session is gone (reaped, or the server
  restarted) and re-initializes.
- **`POST /mcp` with no session id and an `initialize` body** — a new
  session id (`randomUUID()`) and transport are minted, unless
  `MAX_SESSIONS` is already reached (counting initializes still in
  flight), which answers `503`.
- **`POST /mcp` with no session id and a non-`initialize` body** — `400`.

Malformed JSON (or an oversized body) never reaches those handlers: the
error-handling middleware in `src/server.ts` answers with a JSON
`400`/`413` rather than Express's HTML error page.

- **`GET /mcp`** — the transport's SSE stream, resolved by the same header.
- **`DELETE /mcp`** — explicit session teardown, same header.

Both go through `sessionRoute` in `src/server.ts`: a missing
`mcp-session-id` header is a `400`, an unknown one a `404`.

The transport has `enableDnsRebindingProtection: true`, with `allowedHosts`
/ `allowedOrigins` sourced from `ALLOWED_HOSTS` / `ALLOWED_ORIGINS` when
those are non-empty (`newTransport` in `src/server.ts`); see
[threat-model.md](threat-model.md#known-gaps).

Auth (`x-api-key`, constant-time compare in `safeEqual` in
`src/server.ts`; the key itself is validated by `loadApiKey` in
`src/config.ts`) and per-IP rate limiting (`rateLimited` in
`src/server.ts`) run as Express middleware *before* `express.json()` body
parsing, so an unauthenticated or rate-limited caller never gets a
JSON-parse pass spent on their request. Over-limit callers get
`429 {"error":"rate limit exceeded"}` (a JSON-RPC batch over budget gets
the JSON-RPC error shape instead: code `-32000`, same message), and a
separate bound caps concurrent `/mcp` POSTs at 16 total / 8 per IP —
checked before body parsing, answering
`429 {"error":"too many concurrent requests"}` with `Retry-After: 1` —
so unbounded in-flight bodies cannot OOM the process ahead of every
tool-level cap. `TRUST_PROXY` defaults to `false`
in the app, so `req.ip` is the socket peer unless the operator opts in;
compose sets it to `true` for both app services because the Caddyfile
overwrites `X-Forwarded-For`.

Three operational endpoints sit outside the auth middleware
(`OPEN_PATHS` in `src/server.ts`):

- **`GET /live`** — the process is up; always `200`.
- **`GET /ready`**, and its alias **`GET /health`** — `200` when the
  browser backend is connected, `503` when it is not. An unready probe
  also triggers a reconnect attempt (`connectBrowser`, rate-limited to at
  most once every five seconds in the `readiness` handler), because a load
  balancer that stops routing to an unready instance would never send a
  tool call to trigger one.
- **`GET /metrics`** — Prometheus text from `render` in `src/metrics.ts`
  (tool calls and durations, resource reads, SSRF blocks, rate-limit hits,
  CDP connection attempts — the initial connection included, download bytes, active sessions). Unauthenticated on the app itself; the
  bundled Caddyfile answers `404` for it publicly, so a scraper reaches it
  on the internal network only.

## stdio transport

`mcp-browser --stdio` (equivalently `MCP_TRANSPORT=stdio`) serves MCP over
stdin/stdout instead of HTTP (`bootStdio` in `src/server.ts`; the CLI flag
sets `MCP_TRANSPORT` before `src/config.ts` loads). stdio is a private pipe
to the process that spawned it, so there is no HTTP listener and no API key
to check, and there is exactly one implicit session rather than one per
connection. The browser connects lazily on the first tool call. Because
stdout carries JSON-RPC, the logger routes to stderr in this mode
(`src/logger.ts`). The process ends when the client goes away: `bootStdio`
stops on transport close or stdin closing, as well as on the usual shutdown
signals.

## MCP resources

Alongside tools and prompts, `buildServer` registers read-only MCP
resources over the same session state (peek-only: resolved through
`peekSession`, never `getSession`, so listing resources never creates a
session — only tool calls mint one; with the same `MAX_RESPONSE_BYTES`
bounding and the traffic log's cookie scrubbing): a static
`browser://tabs` resource (the
`list_tabs` data) and three templates — `browser://tab/{tabId}/console`,
`browser://tab/{tabId}/traffic` (summary over the whole log plus the most
recent 50 requests), and `browser://tab/{tabId}/dialogs`. Each template's
list callback enumerates the session's current tabs. There is
deliberately no snapshot resource: reading one would mint snapshot refs
as a side effect of a read. Reads are counted
(`mcp_resource_reads_total` in `src/metrics.ts`) and logged like tool
calls, but they are not tool calls, so they do not enter the session log.

## Request guard

The SSRF guard is one predicate, `checkUrlAllowed` in `src/browser.ts`,
applied in the four places listed below, plus two checks after the fact:
`historyStep` re-checks the URL that `back` / `forward` / `reload` landed
on, and `adoptPopup` re-checks a popup's URL once its guard is attached.
The predicate allows http(s) URLs whose host
passes the `URL_ALLOWLIST` suffix match and — unless `ALLOW_PRIVATE_IPS`
is on — whose resolved address is not loopback, private, link-local,
CGNAT, multicast, reserved, or a documentation/benchmark range
(`isBlockedAddress` in `src/browser.ts`), including IPv4-mapped IPv6
addresses and the IPv4 addresses embedded in NAT64 and 6to4 forms. That
covers the CDP control port on loopback and cloud metadata services at
link-local addresses. The guard is active when `ALLOW_PRIVATE_IPS=false`
**or** `URL_ALLOWLIST` is non-empty (`guardEnabled` in `src/browser.ts`),
and `URL_ALLOWLIST` then applies to everything the browser requests —
navigations, redirects, subresources, and WebSockets — not only the URL a
tool was called with.

1. **The tool's own URL.** `assertUrlAllowed` in `src/browser.ts` runs
   `checkUrlAllowed` on the URL a tool was called with, before the browser
   is pointed at it — a clean, immediate error for the common case.
2. **Every first-hop request.** `installGuards` in `src/browser.ts`
   registers a `context.route()` handler on the session's
   `BrowserContext`, so the check runs on the first hop of every request
   of every page, popup, and frame in that context, from its very first
   request.
3. **Every hop of every page target.** `guardPage` in `src/browser.ts`
   attaches a per-page CDP Fetch session that pauses each request of that
   page's target — including every redirect hop — and fails the ones the
   guard rejects.
4. **Page-opened WebSockets.** Request interception never sees WebSocket
   handshakes, so `installGuards` also registers `context.routeWebSocket`
   (unless `SSRF_GUARD_WEBSOCKETS=false`; on by default), which checks the
   socket URL as the equivalent http(s) URL and closes blocked sockets.
   This replaces the page's native `WebSocket` class, which fingerprinting
   scripts can detect.

Layers 2 and 3 overlap because neither is complete alone: Playwright's
`route()` never fires for redirect hops — the browser follows those by
itself — while a per-page CDP session can only attach once its page
exists, too late for a popup's very first load. Together they cover
redirects of ordinary navigations and subresource loads as well as the
first request of any new page.

Request rules compose with the guard by Playwright handler ordering:
the guard's context route is registered first (at session creation),
and each rule's route is registered later, so rules run first and
`route.fallback()` passes a request down to earlier handlers, ending
at the guard. A `block` rule aborts and a `mock` rule fulfills locally
— neither reaches the network — while a `modify` rule rewrites request
headers and *falls back*, never `continue()`s, so the guard (and the
per-page CDP Fetch layer behind it) still judges the destination. The
per-page Fetch session is independent of Playwright's routing: it
still pauses and judges every hop the browser actually makes, which
for a mocked request is none. Rules that match the document navigation
itself are allowed for `block`/`mock`; a mocked document's scripts run
under that URL's origin (see [threat-model.md](threat-model.md)).

While the guard is active, service workers are blocked from registering
(`BLOCK_SERVICE_WORKERS`, on by default; applied when the context is
created in `BrowserSession.create`), because requests made by a service
worker bypass interception entirely.

What the guard does not cover — DNS rebinding, redirect hops of
cross-site iframe requests, and the first redirect chain of a popup — is
listed in [threat-model.md](threat-model.md#known-gaps).

Enabling routing has a side effect worth knowing: it disables Chrome's
HTTP cache, so guarded loads are always cold.

## Traffic capture pipeline

`attachListeners` in `src/browser.ts` wires Playwright page events into
the owning tab's bounded traffic log (`entry.traffic` on the tab's
`PageEntry`). The log is per tab, capped at `MAX_TRAFFIC_ENTRIES`
(default 1000 entries per tab, oldest dropped first), and is reattached
whenever `evaluate`'s timeout path replaces a wedged page with a fresh
one in the same tab (`recreatePage` in `src/browser.ts`). The same
listener set also feeds the tab's browser-console buffer (`console`
messages and uncaught page errors, capped at `MAX_CONSOLE_EVENTS`,
default 500, with each event's text truncated).

1. **`request`** — records id, method, url, resourceType, request headers,
   and a truncated `postData` (capped at `MAX_POST_BODY_BYTES`, default
   4096 bytes), plus a `postBodyTruncated` flag saying whether that cap
   cut the body — `replay_request` refuses to replay a truncated captured
   body. Stored in a `WeakMap<Request, TrafficEntry>` keyed by the
   live Playwright `Request` object, and pushed onto the tab's ring
   buffer. The URL itself is truncated to a fixed field cap
   (`MAX_URL_BYTES` in `src/browser.ts`) so one page-controlled `data:`
   URL cannot pin megabytes per entry.
2. **`response`** — fills in status, statusText, response headers, MIME
   type, and a best-effort `sizeBytes`. The Playwright `Response` itself is
   also retained in a `WeakMap` keyed by the traffic entry (never on the
   serialized entry), so `get_response_body` can read the body on demand
   until the browser discards it (after navigation, say). `sizeBytes` is
   the `content-length` header when
   present; otherwise a bounded body read, and only for text-like
   content-types (`measureResponseSize` in `src/browser.ts`, capped at
   `MAX_BODY_MEASURE_BYTES`) — never for images/video/fonts/downloads,
   and discarded (reported as unknown) above that cap rather than kept.
3. **`requestfinished`** — fills in `timingMs` from Playwright's request
   timing and `finishedAt`.
4. **`requestfailed`** — records the failure's `errorText`.

Cookie headers follow the same gate as the cookie tools: without
`ALLOW_COOKIES=true`, `cookie` and `set-cookie` values in both captured
request and response headers are replaced by a redaction marker and never
stored (`scrubCookieHeaders` in `src/browser.ts`). Before scrubbing, the
response listener also reduces each `Set-Cookie` header to attribute
metadata only (name, domain, Secure/HttpOnly/SameSite) in a WeakMap
side-table on the tab — the value is discarded unread — which is what
`audit_page` reports. Other headers and
bodies in captured traffic are not redacted — see
[threat-model.md](threat-model.md#known-gaps).

`wait_for_response` scans the same log first, then subscribes to the
tab's response completions (a waiter set on the tab's `PageEntry`,
notified by the `response` listener above) instead of polling.
`get_traffic` reads one tab's accumulated log (optionally filtered, and
optionally for a specific `tabId`); the filter itself is the pure
`filterTraffic` in `src/analysis.ts`. `analyze_traffic` clears the active
tab's log, navigates, waits `settleMs` for late async requests, and
returns the log plus a summary — or, when the navigation times out, skips
the wait and returns what was captured with `timedOut: true` (`summarize` in `src/browser.ts`, whose
own failure/domain lists are field-capped). Both cap what's returned to
the model via `boundedTraffic` in `buildServer` (`src/tools.ts`), which
halves the shown slice until the serialized payload fits
`MAX_RESPONSE_BYTES`.

WebSocket traffic does not go through these events. The same
`attachListeners` also follows each page's `websocket` event into a per-tab
`WebSocketLog` (`src/websocket-log.ts`), read by `get_websocket_messages` and
reset together with the traffic log. It keeps at most 100 connections (the
oldest closed one is dropped first), 500 messages and 4096 bytes of each text
message; of a binary message only the size is kept. Playwright forgets a
page's sockets when the main frame commits a new document, so their `close`
may never arrive: a `framenavigated` that follows a main-frame navigation
request marks the open connections closed (a later message reopens one), while
a same-document change such as `pushState` leaves them open. Messages and URLs
are not redacted. Sockets blocked by the guard or a request rule never open,
so they are not listed; sockets opened in web workers may be missing, and
empty messages and ping/pong frames are not reported. Binary messages the page
sends may be missing as well: Chromium is not expected to report the content of
a sent `Blob`, and Playwright drops frames without content. The guard's
WebSocket route resends binary messages as a `Blob` while the socket's
`binaryType` is the default `"blob"`.

## Backend selection via `CDP_URL`

The only thing that differs between the two deployed instances of the image
is `CDP_URL` (plus the internal port each listens on). `CDP_URL` defaults to `http://127.0.0.1:9222` (parsed by
`loadCdpUrl` in `src/config.ts`). In compose, the browser-a instance points
at Obscura's CDP port and browser-b at CloakBrowser's, both on the internal
network only. The application has no backend-specific logic — "use
browser-a" vs. "use browser-b" is a choice made at the MCP-client level
(two separate entries in `.mcp.json`, see the
[README Quick start](../README.md#connect-claude-code)), not inside this
codebase.

Three URL forms are accepted:

- An `http(s)://` URL is resolved through the backend's `/json/version`
  endpoint to find the browser WebSocket — what stock Chrome requires.
- A `ws(s)://` URL is used as the browser WebSocket directly.
- A bare `ws://host:port` that fails to connect falls back to the
  equivalent `http://` discovery form (`cdpEndpointCandidates` in
  `src/browser.ts` tries the candidates in order).

Stock Chrome only accepts a WebSocket at its full `/devtools/browser/<id>`
path, so prefer `http://127.0.0.1:9222` locally; a bare `ws://host:port`
still connects, through that fallback.

## Source layout

- `src/cli.ts` — process entrypoint: argv flags (`--config`,
  `--print-config`, `--validate-config`, `--stdio`, `--version`,
  `--help`), YAML config overlay, transport selection.
- `src/env-names.ts` — the recognised variable names, importable without
  parsing the environment.
- `src/config.ts` — every *application* env var this module reads goes
  into the frozen `config` object, parsed and validated once at startup;
  deployment variables (`DOMAIN`, `ACME_EMAIL`, `MCP_[AB]_PORT`,
  `*_IMAGE`/`*_DIGEST`) are only recognised by name here for
  compose/Caddy, and `OTEL_*` is read by `src/otel.ts` — none of those
  appear in `--print-config` output.
- `src/server.ts` — the Express app (auth, rate limiting, Streamable HTTP
  session lifecycle, `/live` / `/ready` / `/health` / `/metrics`) and the
  stdio entrypoint (`boot`, `bootStdio`).
- `src/tools.ts` — `buildServer`: every MCP tool, including the gated
  `evaluate` and cookie tools.
- `src/browser.ts` — the SSRF guard predicate, the shared CDP connection,
  and `BrowserSession`: tabs, guards, traffic capture, snapshot refs,
  downloads.
- `src/analysis.ts` — pure dialog-policy, scroll-mode, emulation-state,
  query-shaping, traffic-filter, `run_steps`-bounding, metadata and table
  helpers, request-rule pattern/header validation, the HAR builder,
  network-condition presets, and storage shaping/state validation, with
  no browser dependency, unit-tested in `src/selftest.ts`.
- `src/insight.ts` — the pure analysis behind `discover_api`,
  `export_request`, `replay_request`, `audit_page`, `performance_metrics`
  and snapshot diffing: API path templating and body-shape sketching,
  shell/export formatting and replay header shaping, Set-Cookie attribute
  parsing, the page-audit checks and scoring, Core Web Vitals shaping and
  rating, and the LCS snapshot diff — unit-tested in
  `src/insight.test.ts`.
- `src/crawl.ts` — the pure crawl planning behind the `crawl` tool: URL
  normalization, the breadth-first frontier and its
  duplicate/offsite/filtered decisions, include/exclude pattern
  compilation, and robots.txt parsing/matching, unit-tested in
  `src/crawl.test.ts`.
- `src/profiles.ts` — the persisted-profile store: strict name
  validation and in-directory path checks, atomic `0600` writes under a
  `0700` directory, count/size caps, and symlink refusal, unit-tested in
  `src/profiles.test.ts`.
- `src/websocket-log.ts` — the per-tab WebSocket log: its limits, open/closed
  bookkeeping and result shaping, unit-tested in `src/websocket-log.test.ts`.
- `src/session-log.ts` — the per-session activity log's pure core: the
  bounded store behind `get_session_log` and the default-deny argument
  summarizer (redacted URLs, truncated strings, secret values replaced by
  counts/lengths/names), unit-tested in `src/session-log.test.ts`.
- `src/prompts.ts` — the six MCP prompts (`analyze-site-traffic`,
  `fill-and-submit-form`, `extract-page-content`, `debug-page-errors`,
  `audit-site`, `crawl-site`):
  pure message builders (gated-tool aware) plus thin `registerPrompt`
  wiring, registered by `buildServer` from the current configuration.
- `src/redact.ts` — strips credentials from URLs and sensitive header
  fields from anything about to be logged or printed.
- `src/logger.ts` — the pino logger, per-request bindings, and the stderr
  destination used in both transports (stdio needs stdout for the protocol).
- `src/metrics.ts` — process-wide counters, gauge, and histogram rendered
  as Prometheus text.
- `src/otel.ts` — optional OpenTelemetry tracing, enabled only when its
  packages are installed and `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- `src/version.ts` — the package version handed to the MCP server and to
  `--version`.

Tests split by layer: `pnpm test` runs the unit and HTTP-layer suites
(`src/selftest.ts`, `src/*.test.ts`) with no browser, while
`pnpm run e2e` drives a real Chromium end to end (`src/e2e/*.test.ts`) —
including navigation, snapshot refs including iframes, tabs and popups,
downloads and uploads, crawl, profiles, resources, workflows, the request
guard (redirects, subresources, WebSockets, service workers), the cookie
gate, `evaluate` timeout recovery, the stdio transport, and more.
`pnpm run lint` runs the typecheck, eslint, and prettier check; `pnpm run
format` applies prettier; and `pnpm run gen:tool-docs` regenerates
`docs/tools.generated.md`, which CI requires to be current.
