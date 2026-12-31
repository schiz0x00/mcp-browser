# Threat model

A STRIDE-style write-up of what `mcp-browser` defends against, and what it
doesn't. Pairs with [`SECURITY.md`](../SECURITY.md) (how to report a real
finding) and [`architecture.md`](architecture.md) (how the pieces fit).

## Assets

- **Browser session state** — cookies and storage inside a session's
  `BrowserContext`, plus files downloaded from its tabs. Read/write access
  to cookies requires `ALLOW_COOKIES=true`.
- **Persisted profiles** — storage-state files under `PROFILE_DIR`
  (see [Crawl, profiles, resources and the session log](#crawl-profiles-resources-and-the-session-log)):
  credentials at rest, plaintext, when the feature is enabled.
- **The per-session activity log** — redacted tool-call summaries held
  in memory for `get_session_log`; it records that calls happened, never
  the secret values they carried.
- **Captured traffic** — the per-tab request/response log (headers,
  truncated bodies, timing) and the per-tab browser-console buffer.
- **The API key** (`API_KEY`) — the single bearer credential gating every
  authenticated HTTP route. The stdio transport has no key and no listener.
- **The host machine** — the VPS running the containers. A browser backend
  or the app itself getting a foothold here is the worst-case outcome.
- **Tenant isolation** — the guarantee that one MCP session (or tab within
  it) cannot observe another session's page, cookies, downloads, or
  captured traffic — except through persisted profiles when they are
  enabled: a profile saved by one session can be loaded by any other
  (see "Persisted profiles are credentials at rest" below).

## Actors

- **Legitimate MCP client** — Claude Code (or any MCP client) holding a
  valid `x-api-key` over HTTP, or the local process that spawns the stdio
  transport.
- **Attacker via prompt injection in fetched page content** — any page the
  browser visits can contain text aimed at the model reading it back
  through `get_html`, `extract_text`, `analyze_traffic`, `snapshot`, or a
  screenshot.
- **Attacker via direct HTTP to `/mcp`** — anyone who can reach the
  Caddy-fronted port (or, if the operator exposes it, the app port
  directly), with or without a valid key (brute force, leaked key, or
  hitting the pre-auth surface).
- **Malicious or compromised third-party image** — `OBSCURA_IMAGE`,
  `CLOAKBROWSER_IMAGE`, or `CADDY_IMAGE`, all pulled at `:latest` by
  default unless pinned (see [Known gaps](#known-gaps)).

## Threats and mitigations

| STRIDE | Example | Mitigation | Where |
|:--|:--|:--|:--|
| **Spoofing** | Calling `/mcp` without, or with a forged, credential. | `x-api-key` required on every authenticated route; in HTTP mode the process refuses to boot without a key of at least 32 characters and rejects the `.env.example` placeholder. A small set of operational routes bypass auth (see below); stdio needs no key because there is no listener — it is a private pipe to the spawning process. | `src/config.ts` (`loadApiKey`), `src/server.ts` (auth middleware, `OPEN_PATHS`), `src/cli.ts` / `src/server.ts` (`bootStdio`) |
| **Tampering** | Timing side-channel on the key comparison to recover it byte-by-byte. | Both sides hashed to a fixed-length digest first, then compared with `timingSafeEqual` — a length mismatch can't itself leak the key's length. | `src/server.ts` (`safeEqual`) |
| **Repudiation** | No record of which session did what. | Best-effort only: structured JSON logs via pino carry the request id and session id bound per authenticated call, plus the tool name per call; session lifecycle events (reap, close failure) are logged with the session id — `/mcp` route errors and shutdown are logged without one — and tool errors are logged at warn level with the error name and message but no stack trace. Before logging, `src/redact.ts` replaces the `authorization`, `cookie`, `set-cookie`, `x-api-key` and `proxy-authorization` fields, strips userinfo from URLs, blanks query parameters whose name looks like a credential (it contains `token`, `secret`, `passw`, `auth`, `signature`, `credential`, `jwt`, `session` or `api_key`/`apikey`, or is exactly `key`, `code`, `sig` or `pwd`), and blanks a URL fragment that carries `key=value` pairs; any other parameter is logged as is. Within a session, a client can also read its own activity back through `get_session_log`: a bounded in-memory log (`MAX_SESSION_LOG_ENTRIES`, default 500, oldest dropped) of the tool calls in that session that reached a registered handler once a session existed — `run_steps` steps individually (steps rejected before dispatch are recorded too when a session already exists), plus the `run_steps` call itself — with timestamps, success, duration, the cleaned error, and a redacted SUMMARY of the arguments (URLs through `redactUrl`, credential fragments in match fields scrubbed the same way, long strings truncated to 100 chars, and secret-bearing values — cookie values, typed/filled text, an evaluate script beyond its length, request/mock bodies, a `load_state` string, profile contents, `set_storage` entry values, selected option values,
uploaded file contents, a `press_key` key or waited-for text beyond its
length, exact `geolocation` coordinates — never recorded at all, only counts/lengths/names; the summarizer is default-deny per tool in `src/session-log.ts`). The log lives with the session and is dropped when it closes, and recording is best-effort (a call that fails before any session exists leaves no entry). There is still no persistent audit trail — the app writes logs to its own stderr (in both transports), retention is the operator's problem, and a session-closed log cannot be recovered after the fact. | `src/logger.ts` (`logger`, `requestContext`, `boundLogger`), `src/server.ts` (auth middleware, `boot` reaper), `src/tools.ts` (`registerTool`), `src/redact.ts` (`redact`, `redactUrl`), `src/session-log.ts` (`SessionLogStore`, `summarizeToolArgs`) |
| **Information Disclosure** | Session A reads session B's cookies/traffic; the browser reaches internal services or cloud metadata; a response leaks more than intended. | Per-session `BrowserContext`, and per-tab traffic, console buffer, snapshot refs, and download records, never shared across sessions. Without `ALLOW_COOKIES=true` the cookie tools are not registered at all, the Web storage tools (`get_storage`/`set_storage`) share that gate because storage holds the same kind of session secrets, and `cookie`/`set-cookie` values in captured traffic are replaced by a redaction marker; other captured headers and bodies are not redacted (see [Known gaps](#known-gaps)). The four-layer SSRF guard blocks loopback/private/link-local/CGNAT/multicast/reserved ranges — including the CDP control port and `169.254.169.254` — on navigations, subresources, every redirect hop it can see, page-opened WebSockets, and (by blocking registration) service workers. Response/body payloads are size-capped before they reach the model. | `src/browser.ts` (`BrowserSession.create`, `attachListeners`, `scrubCookieHeaders`, `checkUrlAllowed`, `isBlockedAddress`, `installGuards`, `guardPage`), `src/tools.ts` (`buildServer` cookie gate), `src/config.ts` (`maxResponseBytes` and related caps) |
| **Denial of Service** | Flood of sessions, requests, tabs, or downloads, or a wedged page exhausts memory/CPU. | Per-IP sliding-window rate limiting with an LRU cap on distinct IP buckets; hard session cap (`503` at capacity, counting in-flight initializes); per-session tab cap; idle-session reaping; `evaluate` timeout with automatic replacement of the wedged page in the same tab; navigation timeout; bounded per-tab traffic and console buffers; download count and size caps with a size-capped temp filesystem in compose; bounded shutdown with a forced exit. | `src/server.ts` (`rateLimited`, `POST /mcp` handler, `boot`, `onShutdownSignal`), `src/browser.ts` (`evaluate`, `recreatePage`, `installDownloadHandler`), `src/config.ts` (`maxSessions`, `maxTabs`, `sessionTtlMs`, `navTimeoutMs`, `maxDownloads`, `maxDownloadBytes`) |
| **Elevation of Privilege** | Using the browser as a pivot to reach the internal network, the CDP port itself, or drive JS/cookie capabilities that weren't opted into. | The SSRF guard is on by default (`ALLOW_PRIVATE_IPS=false`) and blocks private/reserved ranges across navigations, redirects, subresources, and WebSockets; service workers are blocked from registering while it is active. `URL_ALLOWLIST`, when set, restricts every host the browser requests, not only the tool's URL. `evaluate` and the cookie tools are not registered — not merely disabled — unless their gate is explicitly turned on. | `src/browser.ts` (`guardEnabled`, `checkUrlAllowed`, `installGuards`, `guardPage`, `BrowserSession.create`), `src/tools.ts` (`buildServer`), `src/config.ts` (`allowPrivateIps`, `urlAllowlist`, `blockServiceWorkers`, `ssrfGuardWebSockets`) |

### The unauthenticated surface

In HTTP mode, `GET`/`HEAD` requests to `/live`, `/ready`, `/health`, and
`/metrics` bypass the auth and rate-limit middleware (`OPEN_PATHS` in
`src/server.ts`); any other method to those paths authenticates normally.
`/live` only reports that the process is up. `/ready` (and its alias
`/health`) reports whether the browser backend is connected plus the
session count, and triggers a rate-limited reconnect attempt while
disconnected. `/metrics` serves Prometheus text (tool-call counts and
latency, resource reads, SSRF blocks, rate-limit hits, CDP connection
attempts — the initial connection included, download bytes, active
sessions) — counts only, no page content or traffic. The bundled Caddyfile
answers `404` for `/metrics` publicly, so in the bundled deployment a
scraper must already be on the internal network; anyone who can reach the
app port directly bypasses that. The stdio transport has no HTTP surface
at all.

## The lethal trifecta

The comment above the `evaluate` registration in `buildServer`
(`src/tools.ts`) puts it this way:

> Lethal-trifecta risk: the read tools pull attacker-controlled page
> content into the model's context. If `evaluate` is also enabled, a
> prompt injection hidden in that content could induce the model to run
> arbitrary JS in the page and read JS-accessible secrets (non-HttpOnly
> cookies, web storage) — evaluate alone exposes those regardless of
> the cookies gate — and exfiltrate them via `navigate`. Both gates
> default to off.

The three ingredients of Simon Willison's
["lethal trifecta"](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)
are all present in this tool surface once every gate is opened:

1. **Exposure to untrusted content** — `get_html`, `extract_text`,
   `extract_markdown`, `analyze_traffic`, `snapshot`, and `screenshot` all
   put attacker-controlled page content in front of the model.
2. **Arbitrary code execution** — `evaluate` (`ALLOW_EVALUATE=true`) runs
   whatever JS that content talked the model into requesting.
3. **An exfiltration channel** — `navigate` (always on) can send data
   anywhere, as a URL; with `ALLOW_COOKIES=true` the data worth sending
   includes session cookies.

Both gates default to `false` and, when off, the corresponding tools are
never registered — the model doesn't see them in `tools/list`, so there's no
"tool exists but declines" edge to route around. Turning them on means any
page the session visits can attempt to drive that session. Enable only
against sites you trust; see [`docs/tools.md`](tools.md#evaluate).

The two gates are **not independent protections**: `ALLOW_EVALUATE=true`
alone exposes every JS-readable secret in the page — non-HttpOnly cookies
(`document.cookie`) and all local/session storage (where auth tokens
routinely live) — regardless of `ALLOW_COOKIES=false`, which only gates
the dedicated cookie/storage *tools*. An operator who enables `evaluate`
for debugging while keeping cookies off has not kept storage tokens
gated. (HttpOnly cookie values remain inaccessible to page JavaScript
either way.)

## Request rules and storage tools

Request rules (`add_request_rule`) are powerful by design — they
decide what the browser loads — so their composition with the SSRF
guard is the security-critical part:

- Rules are context routes registered **after** the guard's route, so
  Playwright runs them first. `block` aborts and `mock` fulfills
  locally: neither makes a network request, so neither can reach a
  destination the guard would block. `modify` rewrites request headers
  and hands the request on with `route.fallback()` — never
  `route.continue()` — so it still arrives at the guard's handler (and
  the per-page CDP Fetch layer) and is judged. A rule therefore cannot
  disable the guard for anything, including the request it modified.
  Rules match the URL a request starts with. Playwright never routes
  redirect hops, so rules are not re-matched on hops: a guard-blocked
  hop is failed at the CDP layer, and an allowed hop proceeds without
  any rule being consulted. The CDP layer makes no exception for rules
  at all: a request to a guard-blocked destination fails there even when
  a block or mock rule matches it, so a blocked URL cannot be mocked.
- The `Host` header cannot be modified by any rule, and the `Cookie`
  header cannot be modified while `ALLOW_COOKIES=false` (same reasoning
  as the traffic log's cookie scrubbing).
- A rule may match the document navigation itself. Blocking it is
  harmless; **mocking** it deserves care: the mocked document's scripts
  run under that URL's origin, with everything that origin can do in
  the page (read its storage, call its APIs as the page). That is as
  powerful as the page itself — treat a document mock like `evaluate`
  aimed at that origin, not like a harmless stub.

Web storage (`get_storage`/`set_storage`) and the `load_state` restore
sit behind `ALLOW_COOKIES` next to the cookie tools, because
localStorage routinely holds the same session tokens cookies do.
`load_state` uses `BrowserContext.setStorageState`, which **replaces**
the context's cookies/storage rather than merging (anything not in the
state string is cleared), and seeds each origin from a temporary page
whose requests are fulfilled locally — no network request is made for
it, and open tabs are untouched. A state string is validated in full
before anything is cleared, so a malformed restore cannot half-apply.

## Replay and the insight tools

`replay_request` deliberately has **no gate** (neither `ALLOW_EVALUATE`
nor `ALLOW_COOKIES`), and the reasoning matters because it sends
caller-chosen requests. It can do nothing the page's own script — or the
existing ungated tools — could not already do, under identical
constraints:

- The request is issued **only** by a fixed `fetch()` function running
  inside the page of the tab that captured it, with caller data passed
  as arguments. There is no Node-side HTTP client and no
  `context.request`/`APIRequestContext` path, both of which would bypass
  the guard. The replay therefore passes the context route and the
  per-page CDP Fetch layer, any request rules, the traffic log, and
  CORS, and carries the page's own cookies under the browser's normal
  rules — exactly like a request the page made. Arbitrary code never
  runs: the fixed function can only fetch one URL with one
  method/headers/body, which is strictly less than `evaluate`.
- Before that, the final (resolved) URL is run through
  `assertUrlAllowed`, so an override pointing at a blocked host fails
  with the usual message and **no request is made at all** — the
  mid-chain checks remain as the backstop for redirects.
- Header overrides reuse the request-rule validation: `Host` is never
  modifiable, and `Cookie` is not modifiable while `ALLOW_COOKIES=false`.
  Headers `fetch()` controls itself (Host, Cookie, Origin, User-Agent,
  Content-Length, pseudo-headers, hop-by-hop headers) are dropped rather
  than simulated — for overrides exactly as for captured headers — and
  CORS/forbidden-header failures are reported as such instead of being
  worked around.
- The in-page fetch uses pristine `fetch`/`TextDecoder`/`AbortController`
  captured by an init script before any page script runs (non-writable
  bindings), so a visited page that replaced `window.fetch` cannot
  intercept a replay or the captured headers it carries.
- When the replay URL's origin differs from the captured request's
  origin, captured `Authorization`/API-key-style headers are stripped
  (the caller can re-supply one explicitly via `headers`): replaying to
  a caller-chosen origin must not silently forward another origin's
  credentials.
- A captured body truncated at `MAX_POST_BODY_BYTES` (flagged
  `postBodyTruncated` on the traffic entry) is refused unless the caller
  supplies the full body via `body`, so a replay cannot silently send a
  corrupted variant of a state-changing request.
- Conversation-side, it is still a *mutating* capability: it runs
  through the tab's mutation queue, invalidates snapshot refs, is
  annotated destructive, and can change server state (a replayed POST).
  That is the same class of power as clicking the page's own submit
  button after filling its form, which needs no gate either. The
  residual risk is the lethal-trifecta shape of the whole surface — page
  content the model read could talk it into replaying a captured request
  with an edited body — but the exfiltration channels that matter
  (`navigate` with data in the URL, form submission) already exist
  ungated, and replay adds no code execution and no new network reach:
  every destination is guard-checked and CORS-bound in page context.

The read-only insight tools add no new secret exposure beyond the
traffic log they read:

- `audit_page` reports cookie **names and attributes only**. The
  attribute metadata is parsed in the response listener before
  `set-cookie` scrubbing and the value is never stored anywhere (a
  per-tab WeakMap side-table holds the metadata, keyed like the retained
  responses).
- `discover_api` never emits request-body or credential values: bodies
  become type/key sketches, and a query sample whose parameter name
  looks like a credential reuses the log-redaction pattern to become
  `[REDACTED]`.
- `export_request` renders what `get_traffic` already exposes (captured
  headers and untruncated bodies, including `authorization` — see
  [Known gaps](#known-gaps)), except cookie headers, which stay scrubbed
  and omitted while `ALLOW_COOKIES=false`, and truncated bodies, which
  are omitted with a warning.

## Crawl, profiles, resources and the session log

`crawl` executes page scripts on every page it visits, exactly like
`navigate` — it is not a passive fetcher, and the lethal-trifecta
reasoning applies to everything it returns. What keeps it inside the
existing guard: the start URL and every page load go through
`assertUrlAllowed` plus the guarded navigation (context route and
per-page redirect checks), links are only ever collected from the loaded
page and normalized before the frontier (same-origin, or same-site —
last two host labels — with `sameOrigin: false`; never the open web),
and `robots.txt` itself is loaded through the same guarded tab, once per
origin. There is no Node-side HTTP anywhere in it. The crawl runs in a
temporary tab that counts against `MAX_TABS` and is closed afterwards;
it never touches the caller's active tab or refs, and it stops on the
caller's abort, a session close, its time budget, the page cap, or
before a page would push the result over `MAX_RESPONSE_BYTES`.

Persisted profiles are **credentials at rest**. A profile file is a
plaintext storage state (cookies and localStorage — the same secrets
`ALLOW_COOKIES` exists to gate) sitting on the server's disk, and every
client holding the API key can save, load, list names of, and delete
profiles: the API key is the only boundary, and profiles saved from one
session load into any other. The mitigations are the filesystem ones:
files are written atomically (temp file + rename) at mode `0600` in a
directory kept at `0700`, profile count and size are capped
(`MAX_PROFILES`, `MAX_PROFILE_BYTES`), names are restricted to one safe
path segment with the resolved path verified inside `PROFILE_DIR`, and a
symlink planted at a profile path is refused for load, save, and delete
(the store reads and writes through `lstat` checks, never following it).
The contents never pass through the model — save/load exchange names and
counts only — but that protects the wire, not the disk: anyone with read
access to `PROFILE_DIR` has the credentials. Mount it on a dedicated
volume, on a host you trust, and delete profiles you no longer need.

The session activity log (`get_session_log`) is covered under
Repudiation above: per-session, in-memory, redacted summaries only, and
dropped with the session — a client can see what *it* did in this
session, and nothing about other sessions, whose logs die with them.

The MCP resources (`browser://tabs`, `browser://tab/{tabId}/console`,
`/traffic`, `/dialogs`) expose the same session state the corresponding
tools do, with the same bounding and cookie scrubbing, to any client
that can call tools in the session — they add a read path, not new data.
There is no snapshot resource, deliberately: reading one would mint
snapshot refs as a side effect of a read.

## Known gaps

- **A mocked document runs under its URL's origin.** See
  [Request rules and storage tools](#request-rules-and-storage-tools):
  a `mock` rule matching a navigation serves a document whose scripts
  execute with that origin's privileges in the page.
- **DNS rebinding.** Every guard check resolves the hostname itself
  (`checkUrlAllowed` in `src/browser.ts`), and Chrome resolves it again
  when it actually connects; a record that flips address between those two
  lookups can still slip through. The per-request interception layers and
  the redirect-hop recheck narrow the window, but the resolved address is
  never pinned for the request Chrome makes.
- **Redirect hops of cross-site iframe requests.** Out-of-process frames
  have their own CDP target, so a page's per-page Fetch session
  (`guardPage` in `src/browser.ts`) does not see their requests. Their
  first hop is still checked by the context-level route handler
  (`installGuards` in `src/browser.ts`), but that handler never fires for
  redirect hops.
- **A popup's first redirect chain.** A popup is already loading when the
  session adopts it, and its per-page guard attaches afterwards
  (`adoptPopup` in `src/browser.ts`). Redirect hops before the guard
  attaches can be fetched unchecked; the popup's final URL is re-checked
  once the guard is on, and the popup is closed if it fails.
- **Dedicated/shared Web Worker targets are unverified.** The per-page
  CDP Fetch session (`guardPage` in `src/browser.ts`) attaches to page
  targets; whether redirect hops of requests made by dedicated or shared
  workers are seen by any guard layer (or blocked by the browser's own
  private-network policy) has not been verified in this project. Treat
  worker-initiated redirect chains as uncovered, like the
  non-HTTP transports below, until tested.
- **WebSockets opened from a Web Worker are not guarded.** The WebSocket
  check (`installGuards` in `src/browser.ts`) relies on Playwright's
  `routeWebSocket`, which works by a script injected into pages and
  frames; Playwright does not inject it into worker globals, and CDP
  request interception never sees WebSocket handshakes. A page can
  therefore start a dedicated or shared worker that opens a `ws:`/`wss:`
  connection to a host the guard would refuse (a private address, or a
  host outside `URL_ALLOWLIST`), and no request-rule `block` applies to
  it either. Only a WebSocket handshake is possible this way — the worker
  cannot read an ordinary HTTP response from the target — but treat it as
  a real gap: keep internal WebSocket services authenticated, and rely on
  network-level egress controls where that matters.
- **Caller-supplied regex/glob patterns can still backtrack.**
  Request-rule `urlPattern`s are matched by Playwright's engine (globs
  compiled to `RegExp`; `/.../flags` regexes compiled here), and crawl
  `include`/`exclude` patterns by an in-process `RegExp` (crawl patterns
  have no glob form — they are substrings or regexes), so a sufficiently
  adversarial pattern from a client holding the API key could stall the
  event loop. Structural rejection of known catastrophic shapes
  (quantified groups containing alternation or nested quantifiers,
  brace-quantified groups, many-star globs — the star cap applies to
  request-rule globs) and input caps (crawl URLs are tested at ≤8192
  chars) mitigate this, but
  no heuristic proves an arbitrary regex safe — a key-holding client can
  consume server resources in other ways regardless. By contrast,
  **robots.txt patterns are never compiled to `RegExp`**: the origin
  being crawled controls them, so they are matched with a linear
  literal-segment matcher in `src/crawl.ts`.
- **npx examples float and expose the key in argv.** The stdio examples
  under `examples/` run `npx -y mcp-browser` (and the `mcp-remote` bridge)
  unpinned: a compromised or typosquatted release would execute locally
  with the user's privileges on next client start. Pin exact versions
  (`mcp-browser@<version>`) in any real deployment. The bridge examples
  also pass the API key in process argv (`--header x-api-key:<KEY>`),
  readable by any local user via `ps` while it runs; prefer a secret
  mechanism your host supports over argv where possible.
- **Non-HTTP transports are not guarded.** The guard sees HTTP(S)
  requests and WebSocket handshakes. It does not see WebRTC (ICE/STUN/TURN
  packets and data channels a page opens with `RTCPeerConnection`),
  WebTransport, a connection Chrome moves to an HTTP/3 endpoint advertised
  by `Alt-Svc`, or the bare TCP/TLS connection made for a
  `<link rel="preconnect">` hint. Whether a page can use any of these to
  reach a private address depends on the browser's own policy, which this
  project has not tested; treat them as unguarded and rely on network
  isolation of the browser container where that matters.
- **No HTTP cache while the guard routes requests.** Enabling request
  interception disables Chrome's HTTP cache, so guarded loads — including
  every `analyze_traffic` call — are cold loads. More honest for traffic
  analysis, not representative of a returning visitor.
- **`ALLOWED_HOSTS` / `ALLOWED_ORIGINS` ship empty.** The transport's
  DNS-rebinding protection is wired on (`newTransport` in `src/server.ts`)
  but toothless until the operator populates these with the real domain
  and origins; empty means no host/origin restriction is passed to the
  transport.
- **Third-party images are unpinned and unverified.** `OBSCURA_IMAGE`,
  `CLOAKBROWSER_IMAGE`, and `CADDY_IMAGE` default to `:latest` in compose
  unless the operator pins a digest (`OBSCURA_DIGEST`, `CLOAKBROWSER_DIGEST`,
  `CADDY_DIGEST`) or an exact tag; a floating tag can drift CDP protocol
  compatibility out from under `playwright-core` without warning. Separately,
  the app has not been verified against the Obscura and CloakBrowser
  images: their healthcheck paths (the compose healthchecks assume a
  standard `/json/version` endpoint), their writable paths under the
  read-only/tmpfs container configuration, and whether stealth
  fingerprinting survives a fresh `BrowserContext` remain unverified.
- **Authorization headers, request bodies and response bodies in captured
  traffic are not redacted.** Without `ALLOW_COOKIES=true`, only `cookie`
  and `set-cookie` values are scrubbed from captured traffic
  (`scrubCookieHeaders` in `src/browser.ts`). `Authorization` (and similar)
  headers and truncated request bodies are stored as captured and returned
  by `get_traffic` / `analyze_traffic`, and response bodies returned by
  `get_response_body` are page content returned exactly as received (still
  size-capped) even without `ALLOW_COOKIES=true` — so a token used by the
  visited page can reach the model either way. (Log output is redacted
  separately — see Repudiation above — but that does not apply to the
  traffic log itself.)
- **WebSocket messages and URLs are not redacted.**
  `get_websocket_messages` returns what a page sent and received, and the
  socket URLs, as captured (size-capped), even without `ALLOW_COOKIES=true`.
  They can contain tokens or private data and are untrusted page content.
  Message contents are not written to the server log or the session log.
- **Downloads are written to disk before the size cap is checked.**
  `installDownloadHandler` in `src/browser.ts` saves each download into the
  session temp directory first and only then stats it; a file over
  `MAX_DOWNLOAD_BYTES` is deleted and never returned, but its bytes were
  briefly on disk (the capped `/tmp` tmpfs in compose bounds the blast
  radius). A download larger than that tmpfs fails during the save instead.
- **Text payloads are materialised before truncation.** Page text and HTML
  are fully produced by the browser (`getHtml`, `extractText`,
  `extractMarkdown`, `snapshot` in `src/browser.ts`) and only then cut
  down to `MAX_RESPONSE_BYTES` by `truncateText`. The cap bounds what
  reaches the model, not the transient in-memory size of the full payload.
- **WebSocket guarding is detectable.** `context.routeWebSocket`
  (on by default) replaces the page's native `WebSocket` class, which a
  fingerprinting script can spot (`installGuards` in `src/browser.ts`).
  Turning it off with `SSRF_GUARD_WEBSOCKETS=false` restores the native
  class but leaves page-opened WebSockets unchecked.
- **End-to-end coverage exists; third-party backends are the unverified
  part.** `pnpm test` runs unit and HTTP-layer suites with no browser, and
  `pnpm run e2e` drives a real Chromium end to end — navigation,
  snapshot refs including iframes, tabs and popups, downloads, the request
  guard (redirects, subresources, WebSockets, service workers), the cookie
  gate, `evaluate` timeout recovery, and the stdio transport. The server
  has been run end to end against real Chromium in those tests. What has
  not been verified is the third-party Obscura and CloakBrowser images
  (see above).

## Out of scope

Anything that requires the operator to have opted into it. `ALLOW_EVALUATE`,
`ALLOW_COOKIES`, and `ALLOW_PRIVATE_IPS` all default to `false` and are
documented as dangerous; so are the guard opt-outs (`SSRF_GUARD_WEBSOCKETS`
and `BLOCK_SERVICE_WORKERS` set to `false`). Turning one on and then
reaching the capability it grants — or, for `ALLOW_PRIVATE_IPS`, reaching
private addresses on purpose — is the feature working as designed, not a
vulnerability. Mirrors [`SECURITY.md`](../SECURITY.md#scope).
