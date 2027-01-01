# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0](https://github.com/schiz0x00/mcp-browser/compare/v1.1.0...v1.2.0) (2027-01-01)


### Features

* clearer config and option errors, safer password redaction ([#18](https://github.com/schiz0x00/mcp-browser/issues/18)) ([2367ea6](https://github.com/schiz0x00/mcp-browser/commit/2367ea6efd4ec7369675f03dbec341092a5f7453))
* show WebSocket connections and messages with get_websocket_messages ([#20](https://github.com/schiz0x00/mcp-browser/issues/20)) ([7637c33](https://github.com/schiz0x00/mcp-browser/commit/7637c33b90883addbcff533de272a56271f87a3b))


### Bug Fixes

* keep config file text out of YAML parse errors ([442ebc6](https://github.com/schiz0x00/mcp-browser/commit/442ebc63cad1f690171a3fa19479aedf9d472470))
* report a crawl as aborted when its tab closes during the last page load ([#19](https://github.com/schiz0x00/mcp-browser/issues/19)) ([24db97f](https://github.com/schiz0x00/mcp-browser/commit/24db97f6a6f0c97912a23e4c91c8f05b214f7c0e))

## [1.1.0](https://github.com/schiz0x00/mcp-browser/compare/v1.0.0...v1.1.0) (2026-12-11)


### Features

* add observability, expand tool surface, CLI entrypoint, packaging scaffolding ([ab97232](https://github.com/schiz0x00/mcp-browser/commit/ab972325d598677cd2c71647983382e9abf741e5))
* **analysis:** pure logic for traffic filters, HAR, request rules, tables, metadata and storage state ([d6c8cfd](https://github.com/schiz0x00/mcp-browser/commit/d6c8cfdda012ab6b12188e261a65443c01ffe775))
* **browser:** request guard hardening and session support for the new tools ([ff60b6c](https://github.com/schiz0x00/mcp-browser/commit/ff60b6cf1e3584d145e31c5af4f98b7ec5abefdc))
* **core:** config validation, log redaction, version module, metrics and tracing updates ([1c65eaf](https://github.com/schiz0x00/mcp-browser/commit/1c65eaf15cf4fc439d144ea67b37f7d3432f21e4))
* **crawl:** crawl frontier, URL normalization and linear-time robots.txt matching ([277a2f7](https://github.com/schiz0x00/mcp-browser/commit/277a2f733458607a7c960ada7420342e59560aad))
* **examples:** add MCP client config snippets for Claude Code, Desktop, Cursor, Windsurf, Cline ([519409c](https://github.com/schiz0x00/mcp-browser/commit/519409c1007f53b68cff6b45b5bb67cf02621b45))
* **insight:** API discovery, request export, page audit, performance rating and snapshot diff ([850be47](https://github.com/schiz0x00/mcp-browser/commit/850be475648c3ea6b6dff79d0002e71aad1cfee1))
* **profiles:** server-side profile store with atomic writes and symlink refusal ([4cdffe5](https://github.com/schiz0x00/mcp-browser/commit/4cdffe558fcf4bf3edca4f78544d75f37054e2f6))
* **prompts:** MCP prompts for traffic analysis, forms, extraction, debugging, audit and crawl ([00dc537](https://github.com/schiz0x00/mcp-browser/commit/00dc53795a629fcd9e649ac85a1e4292bf738dca))
* **server:** split tool surface into tools.ts; add new tools, resources, run_steps and stdio fixes ([5fc3fdf](https://github.com/schiz0x00/mcp-browser/commit/5fc3fdf0a0b3b3a16f19da9fb8997e422d1f557f))
* **session-log:** per-session activity log with default-deny argument summaries ([da64084](https://github.com/schiz0x00/mcp-browser/commit/da64084a3d728cc3e586dd28fa4e17422cb90a16))


### Bug Fixes

* audit round 6 — bounded CDP session creation, redaction hardening, tab lifecycle and rule validation ([f118823](https://github.com/schiz0x00/mcp-browser/commit/f11882377e03040075f96e0a024ac1dcdc403790))


### Documentation

* add architecture, threat model, tools reference, changelog, README updates ([f9132fc](https://github.com/schiz0x00/mcp-browser/commit/f9132fc1d40b221510e5a81124c06a47f3e0731e))
* **examples:** update client config examples and add YAML config example ([f8ae924](https://github.com/schiz0x00/mcp-browser/commit/f8ae9247d3a5f07ab0a5ae98255349b3328e1315))
* round 6 — worker WebSocket gap, WebSocket rule preconditions, logging and config example corrections ([705620b](https://github.com/schiz0x00/mcp-browser/commit/705620b46aef1eed0600142691f936fde7263f15))
* tool reference, architecture, threat model, README and changelog for the expanded tool set ([05927ea](https://github.com/schiz0x00/mcp-browser/commit/05927ea8bce6d90870eb14315a76e02ad0a828cb))

## [Unreleased]

### Security

- **Redirects are now actually checked.** The request guard relied on
  Playwright's `route()`, which never fires for redirect hops — a public URL
  that 302'd to a private address was followed. Each page now also gets a
  CDP Fetch session that pauses and checks every hop.
- **WebSockets and service workers** no longer bypass the guard: page-opened
  WebSockets are checked (`SSRF_GUARD_WEBSOCKETS`, default on) and service
  workers are blocked from registering while the guard is active
  (`BLOCK_SERVICE_WORKERS`, default on).
- **`URL_ALLOWLIST` is enforced on redirects and subresources even with
  `ALLOW_PRIVATE_IPS=true`** (the guard used to be switched off entirely).
- **Cookie values no longer leak through the traffic log.** Without
  `ALLOW_COOKIES=true`, `cookie` / `set-cookie` header values in captured
  traffic are replaced by a marker.
- The blocked-address list now covers IPv4-compatible, NAT64- and
  6to4-embedded, Teredo, site-local and discard-only IPv6 ranges.
- Download file names from the browser are reduced to a safe path segment;
  downloads over `MAX_DOWNLOAD_BYTES` are deleted as soon as they finish.
- Per-session caps on open tabs (`MAX_TABS`) and kept downloads
  (`MAX_DOWNLOADS`); size caps on screenshots, PDFs, console messages,
  captured URLs and `evaluate` results.
- `/metrics` is no longer reachable through the bundled Caddy config.
- Dependencies updated to clear every known advisory (`pnpm audit --prod`),
  including the move to zod 4.
- **Exported request snippets quote the HTTP method in every format**
  (`export_request` httpie previously emitted a page-controlled method
  such as `x|id` unquoted, so pasting the snippet could execute it).
- **Robots.txt patterns are no longer compiled to `RegExp`** (a hostile
  origin's `/*a*a*…$` pattern could freeze the event loop during a crawl):
  they are matched with a linear literal-segment matcher, selected once
  per origin, with pattern-length and rule-count caps.
- **Caller regex/glob guards tightened**: quantified groups containing
  alternation or nested quantifiers (`(a|aa)+`, `((a)+)+`, `(a+){2,}`) are
  rejected for crawl patterns and request rules, globs with more than 4
  `*` segments are rejected for request rules (crawl patterns are
  substrings or regexes, never globs), and crawl matching runs against at
  most 8192 chars.
- **CDP connect errors no longer embed the endpoint**: a credentialed
  `CDP_URL` (userinfo/query token) in Playwright's error is redacted to a
  generic line for the client; details go to server logs only. YAML
  `--config` parse errors likewise report reason/line/column without the
  config snippet.
- **`replay_request` hardening**: it uses pristine `fetch` captured
  before page scripts (a page-patched `window.fetch` cannot intercept
  it), strips captured `Authorization`/API-key headers on cross-origin
  replays unless re-supplied, and drops browser-forbidden headers from
  overrides as well as captured headers.
- **Mock request rules cannot plant cookies while the cookie gate is
  off** (`Set-Cookie` response header rejected like `Cookie`).
- **JSON-RPC batches are charged per message** against the rate limit
  (previously once per HTTP request), concurrent `/mcp` POSTs are capped
  (16 total / 8 per IP, before body parsing), and DNS lookups are
  coalesced per host with a bounded in-flight cap and a short
  blocked-verdict cache, so a hostile page cannot saturate the shared
  resolver threadpool with unique-host subresources.
- Blocked IPv6 ranges now include documentation `3fff::/20`; the
  IPv4-translated `::ffff:0:0/96` prefix is judged by its embedded IPv4.

### Added

- **Accessibility snapshots and ref-driven interaction:** `snapshot`,
  `click_ref`, `type`, `fill`, `hover_ref`, `select_option`, `press_key`,
  `drag`, `wait_for_ref`, `wait_for_text`, `wait_for_load_state`.
- **Page reading and history:** `extract_text`, `extract_markdown`,
  `console_log`, `back`, `forward`, `reload`.
- **Tabs:** `new_tab`, `list_tabs`, `switch_tab`, `close_tab`; popups are
  adopted as tabs. Traffic, console and refs are per tab.
- **Files:** `download_file`, `upload`, `pdf`; `screenshot` gained element,
  full-page, clip and JPEG options.
- **Response bodies:** `get_response_body` reads the body of a captured
  request by its traffic id — UTF-8 (truncated) for text-like responses,
  base64 under `MAX_DOWNLOAD_BYTES` otherwise. Bodies are not redacted.
- **Scrolling and structured extraction without refs:** `scroll` (by ref,
  to top/bottom, or by pixel delta; does not invalidate refs, so it can
  trigger lazy-loaded content) and `query_elements` (selector extraction
  of tag/text/attributes/resolved URLs, no snapshot or `evaluate` needed).
- **JavaScript dialogs:** dialogs are answered automatically under a
  session policy (`set_dialog_handler`; default dismiss, `beforeunload`
  always accepted, optional one-shot `once` and prompt text) and recorded
  per tab for `get_dialogs`, instead of being silently auto-dismissed.
- **Emulation:** `emulate` sets per-tab viewport, color scheme, reduced
  motion, media type, user agent, locale, timezone and geolocation (or
  clears them with `reset` — fields given alongside `reset: true` apply
  on top of the cleared state), returns the state in force, and keeps it
  across page recreation.
- **Workflows:** `fill_form` fills many fields from one snapshot in a
  single call (checkbox/radio via boolean, `<select>` via string(s), text
  fields via string; all refs validated before anything is touched, an
  optional submit ref clicked last), and `run_steps` runs a known sequence
  of existing tools in order in one call — same handlers, strict
  validation and metrics as direct calls, per-step results (JSON embedded
  parsed except for raw-text tools — `extract_text`, `extract_markdown`,
  `get_html`, `snapshot`, `export_request`, `extract_table` in
  csv/markdown formats — whose results stay strings; screenshot,
  `download_file` and `pdf` binary results replaced by placeholder
  notes), `stopOnError`, and no nesting.
- **Waiting on network and richer reads:** `wait_for_response` resolves
  when a matching request gets a response (with `sinceId` to skip
  already-handled ones) and returns its traffic entry; `get_traffic`
  gains `method`, `statusMin`/`statusMax`, `failedOnly`, `sinceId` and
  `mimeContains` filters; `extract_metadata` returns a page's
  description/canonical/Open Graph/Twitter/parsed JSON-LD/feeds/icons/
  headings in one call; `extract_table` returns one table as JSON, CSV
  or Markdown.
- **Storage state:** `save_state` / `load_state` (behind `ALLOW_COOKIES`);
  `set_cookies` accepts `expires`, `httpOnly`, `secure`, `sameSite`.
  `load_state` now also restores per-origin localStorage (it replaces
  the context's cookies/storage via `setStorageState`, after validating
  the whole input) and reports `localStorageEntries`.
- **Web storage tools:** `get_storage` / `set_storage` (behind
  `ALLOW_COOKIES`, like the cookie tools — storage holds the same
  session secrets) read and write the active tab origin's
  local/session storage with capped, bounded results and a clear error
  on opaque origins.
- **Request rules:** `add_request_rule` / `list_request_rules` /
  `remove_request_rule` — session-wide, context-level rules (max 50)
  that block, mock (fulfilled locally, no network request), or modify
  (headers set/removed, then handed to the SSRF guard via `fallback()`)
  matching requests, by Playwright glob or `/.../flags` regex, with
  per-rule hit counts. The Host header (and Cookie while
  `ALLOW_COOKIES` is off) cannot be modified.
- **HAR export:** `export_har` returns a tab's captured traffic as a
  HAR 1.2 document for devtools/standard tooling, optionally embedding
  still-available text-like bodies, bounded by dropping oldest entries.
- **Network conditions:** `set_network_conditions` throttles a tab
  (offline, latency, throughput, CPU slowdown, or a
  `slow-3g`/`fast-3g`/`4g`/`offline`/`none` preset) over CDP without
  invalidating refs, kept across page recreation.
- **Traffic insight:** `discover_api` reverse-engineers a tab's backend
  API from captured traffic (templated `{id}`/`{uuid}`/`{token}`/`{date}`
  paths merged, call/status counts, query samples with credential-named
  parameters redacted, request-body shapes by key/type only, GraphQL
  operation names); `export_request` renders a captured request as a
  shell-quoted curl/fetch/httpie snippet (truncated bodies and scrubbed
  cookies called out in comments, never exported); `replay_request`
  re-sends a captured request from inside its page — through the guard,
  request rules, CORS and the page's own cookies, with an up-front
  `assertUrlAllowed` check and a refusal to replay truncated captured
  bodies (`postBodyTruncated` now flags them on traffic entries) —
  mutating and annotated destructive, deliberately not behind the
  `evaluate` gate (see docs/threat-model.md).
- **Page audit and performance:** `audit_page` reviews a page from its
  document headers, captured traffic, cookie attribute metadata recorded
  at capture time (names/flags only, never values) and DOM forms/SRI —
  a 0–100 score with severity-sorted findings (CSP/HSTS/cookie/CORS/
  mixed-content/password-form/third-party/version-disclosure checks);
  `performance_metrics` returns Core Web Vitals and load timing from
  buffered PerformanceObservers with published good/needs-improvement/
  poor ratings and nulls instead of fabricated values.
- **Snapshot diffs:** `snapshot` with `diff: true` returns only what
  changed since the tab's previous snapshot (LCS over ref-masked lines,
  `+`/`-` lines with unchanged ancestors as context, the new refs valid
  throughout), falling back to the full snapshot when there is no
  baseline, the URL changed, either snapshot was truncated, or the diff
  would not be smaller.
- **MCP prompts:** `analyze-site-traffic`, `fill-and-submit-form`,
  `extract-page-content`, `debug-page-errors` and `audit-site` (chains
  `analyze_traffic` → `audit_page` → `performance_metrics` →
  `discover_api` into a prioritized report) package the multi-tool
  workflows as server prompts; each names only tools registered in the
  current configuration and repeats that page content is untrusted data.
  `analyze-site-traffic` now also points at `discover_api` and
  `export_har`.
- **Site crawling:** `crawl` runs a bounded breadth-first crawl in one
  call — its own temporary tab (counting against `MAX_TABS`, closed
  afterwards, caller's tab and refs untouched), same-origin by default
  or same-site (last two host labels) with `sameOrigin: false`,
  include/exclude substring or `/regex/` filters, `robots.txt` honoured
  per origin (loaded through the guarded tab; longest-match Allow/
  Disallow, Crawl-delay capped at 10s), politeness delay, time budget,
  per-page text/markdown/metadata extraction, skipped counts
  (robots/filtered/duplicate/offsite/nonHtml/limit) and a stop reason
  (done/maxPages/timeBudget/responseSize, with the response bounded by
  `MAX_RESPONSE_BYTES` and still valid JSON). Every load goes through
  the SSRF guard like `navigate` — page scripts execute on visited
  pages — and progress notifications are sent when the caller supplies
  a progress token. The `crawl-site` prompt packages the workflow.
- **Persisted profiles:** `save_profile` / `load_profile` /
  `list_profiles` / `delete_profile` keep named storage-state profiles
  server-side under the new `PROFILE_DIR` (registered only with
  `ALLOW_COOKIES` + `PROFILE_DIR`; contents never pass through the
  model). Files are written atomically at mode 0600 in a 0700 directory
  with strict name validation, in-directory path verification, symlink
  refusal, and `MAX_PROFILES` / `MAX_PROFILE_BYTES` caps. They are
  credentials at rest — plaintext, shared by every client holding the
  API key; mount a dedicated volume.
- **MCP resources:** `browser://tabs` plus per-tab templates
  (`browser://tab/{tabId}/console`, `/traffic` — summary plus the most
  recent 50 requests — and `/dialogs`) expose session state read-only
  with the tools' bounding and cookie scrubbing; template listings
  enumerate current tabs, reads are counted in a new
  `mcp_resource_reads_total` metric and logged like tool calls, and
  there is deliberately no snapshot resource.
- **Session activity log:** `get_session_log` returns a bounded
  per-session record of tool calls (`MAX_SESSION_LOG_ENTRIES`, default
  500) with redacted argument summaries — URLs redacted, long strings
  truncated, secret-bearing values (cookie values, typed/filled text,
  evaluate scripts, request/mock bodies, `load_state` strings, profile
  contents, `set_storage` values, selected-option values, upload contents)
  never recorded. It lives in memory with the session and is
  dropped when the session closes; it is not an audit trail.
- **stdio transport.** `mcp-browser --stdio` (or `MCP_TRANSPORT=stdio`)
  speaks MCP over stdin/stdout with no HTTP listener and no API key; logs go
  to stderr and the process exits when its client disconnects.
- **CLI** (`dist/cli.js`, the `mcp-browser` bin): `--config <yaml>`,
  `--print-config`, `--validate-config`, `--stdio`, `--version`, `--help`.
  A YAML config file only fills keys the environment leaves unset.
- **Observability:** structured `pino` logs with per-request ids;
  Prometheus metrics at `GET /metrics`; `GET /live` and `GET /ready`
  (`/health` is an alias of `/ready`); optional OpenTelemetry tracing.
- **Packaging:** npm package with provenance, multi-arch GHCR image with
  SBOM and cosign signature, release-please automation.
- **Tests and tooling:** end-to-end suite against real Chromium, HTTP-layer
  tests, ESLint + Prettier, generated tool reference
  (`docs/tools.generated.md`) checked in CI.

### Changed

- **`CDP_URL` now defaults to `http://127.0.0.1:9222`.** The old
  `ws://127.0.0.1:9222` default is rejected by stock Chrome. A bare
  `ws://host:port` still works: it falls back to HTTP discovery.
- A request with an unknown `mcp-session-id` now gets `404` (was `400`), so
  clients know to start a new session after a restart or an idle reap.
- `timeoutMs` arguments must be at least 1 (0 meant "wait forever"), and
  the config timeouts and count limits reject zero likewise
  (`MAX_POST_BODY_BYTES` and `MAX_BODY_MEASURE_BYTES` may still be 0).
- `PORT` must be 1–65535; a `--config` file key that is not a known variable
  is an error; an idle session is no longer reaped while a call is in
  flight; `429` responses carry `Retry-After`; `upload` content must be
  valid standard base64; `download_file` waits for a download that is still
  saving.
- Snapshot refs resolve to the exact element, including inside iframes.
- `extract_markdown` no longer includes script and style source.
- A timed-out `evaluate` resets its tab in place instead of leaving a
  second, untracked tab behind.
- `TRUST_PROXY` is set by `docker-compose.yml`; `.env.example` now shows the
  app default (`false`).
- The container starts `dist/cli.js` and ships only runtime sources.

- **Tool behavior:**
  - `click` clicks the first element matching its selector instead of
    failing when several match; `click` and `wait_for_selector` document
    that any Playwright selector is accepted.
  - Mutating calls on one tab run one at a time; a second ref action made
    from the same snapshot is rejected as stale.
  - Snapshot refs are invalidated even when a mutating call fails, and by
    `evaluate` and every navigation (including a failed one). `hover_ref`
    no longer invalidates them.
  - `click`, `click_ref`, `press_key` and `type` return the page URL;
    `back` / `forward` / `reload` add `navigated`; `close_tab` adds
    `activeTabId`; `get_traffic` adds `tabTotalRequests`;
    `analyze_traffic` adds `timedOut` and returns what it captured when a
    page never goes idle; an oversized `download_file` result includes
    `filename`, and a failed or cancelled download is reported as the
    newest attempt instead of returning the previous file.
  - `screenshot` rejects option combinations it used to ignore (`ref` with
    `fullPage` / `clip`, `fullPage` with `clip`, `quality` without
    `format: "jpeg"`), and `clip` values are range-checked.
  - `extract_markdown` converts the page body (or the element given by `ref`), drops `noscript` /
    `template` / `iframe` content, and emits ATX headings and fenced code.
  - Tool inputs gained maximum sizes (`url` 8192, selector 2000, `type`
    text 10000, `fill` value and `evaluate` script 100000, `upload` 20
    files, `set_cookies` 1–500 entries, `select_option` 100 values).
  - Error messages no longer carry terminal color codes or Playwright's
    call log. Tools carry MCP annotations and the server sends
    `instructions`.
  - Text truncated to a size cap now fits the cap including its marker.
- **HTTP:** missing-session and malformed-body errors are JSON-RPC error
  objects (codes -32600 / -32001 / -32700) instead of "-32000 No valid
  session" or plain text; unknown paths get a JSON 404; an `x-request-id`
  outside `[\w.-]{1,64}` is replaced with a generated id; the request-body
  limit follows `MAX_UPLOAD_TOTAL_BYTES` (4/3 of it plus 1 MiB) instead of a
  fixed 10 MB.
- **Configuration:** integers must be plain decimal digits;
  `MAX_RESPONSE_BYTES` must be at least 1024 and `SESSION_TTL_MS` at least
  1000; invalid `MCP_TRANSPORT`, `LOG_LEVEL` or `CDP_URL` values are fatal.
- **Backends:** a session now fails to start on a CDP backend that does not
  support the `Fetch` domain, which the redirect guard needs (set
  `ALLOW_PRIVATE_IPS=true` with no `URL_ALLOWLIST` to run without the guard).
- **Logs:** tool errors are logged as `error: {name, message}` without a
  stack; idle-session reaping is logged at info; shutdown logs `reason`;
  uncaught exceptions are logged at fatal.

### Removed

- `SSRF_PIN_IP`, a setting that was parsed but never did anything.

### Fixed

- Audit-hardening round: the caller-regex catastrophic-backtracking screen
  no longer skips the pattern tail after a lookbehind (`(?<=a)((b|bb)+)`
  was accepted); `audit_page`'s cookie judging and `discover_api`'s
  query-param accumulation are bounded during collection (past-cap
  cookies/params still count, without materializing unbounded objects);
  robots rules are compiled once per origin instead of re-split per URL;
  the crawl frontier classifies links before charging its retention
  budget (eligible links past the budget count as `skipped.limit`);
  `redactUrl` is linear on repeat-heavy URLs; snapshot diffs intern lines
  instead of comparing long strings per DP cell; `validateStorageState`
  measures the ~4KiB cookie cap in UTF-8 bytes.
- Wedged-page paths are bounded everywhere: `get_html`/`extract_text`/
  `extract_markdown`/page titles and keyboard dispatches now time out
  instead of hanging a tab's mutation queue forever, `export_har`
  body-reading has a total deadline (and refreshes entries completed
  mid-export), download saves time out and release their slot, and
  timeout errors only claim "the tab was reset" when the page actually
  swapped. `recreatePage` no longer orphans the old page when recovery
  fails partway, and invalidates refs immediately at the swap.
- Geolocation grants are refcounted per origin under a session lock
  (re-granting releases the previous origin, a failed override rolls
  back, recreation re-grants the stored origin instead of widening to
  context-wide, and every tab-deletion path releases the grant).
- Client cancellation is honored: `ctx.signal` reaches the mutating and
  waiting tools (including `new_tab`, `query_elements`, and the
  request-rule operations, whose lock re-checks abort at execution time;
  `close_tab` itself is not signal-aware), queued mutations reject instead of executing after a
  cancel/tab-close/page-reset, `wait_for_response` waiters settle
  promptly on tab/session close (and on abort), and concurrent
  `snapshot` calls are serialized so refs cannot publish out of order.
  Ref operations are stamped with their snapshot generation, so a newer
  snapshot's tokens cannot resurrect a queued older operation.
- HTTP lifecycle: the concurrent-POST bound matches `/mcp` spellings
  (`/mcp/`, `/MCP`); a client disconnect mid-POST closes the transport
  instead of leaving the handler running unprotected; shutdown closes
  still-initializing transports, destroys live sockets, and awaits
  in-flight session teardowns; a second shutdown signal force-exits,
  and a failed shutdown exits non-zero. Logs are synchronous stderr in
  both transports. `SHUTDOWN_TIMEOUT_MS` is capped at 600000 (values
  past Node's timer range previously fired immediately).
- Profile saves no longer retain the parsed state tree behind the write
  lock (counts only), the write queue is bounded, and stale `.tmp-*`
  remnants from a killed process are swept by the next save/delete.
  `set_cookies`/`get_cookies` now serialize with `load_state`/`save_state`.
- The release workflow could never run: it waited for a tag push that
  release-please makes with a token that does not trigger workflows.
  Releasing and publishing now happen in one workflow.
- `upload` calls near `MAX_UPLOAD_TOTAL_BYTES` were rejected by a smaller
  request-body limit.
- Malformed request bodies get a JSON error instead of an HTML page.
- A failed navigation no longer cancels the next one.
- The stdio server no longer outlives its client.
- After the browser backend restarted, existing sessions kept using their
  dead browser context; they now get a fresh one.
- A `drag` queued behind another call could check its destination ref
  against the wrong tab.
- An empty or comment-only `--config` file is accepted again.
- Audit-finding fixes: log redaction now catches credentials after `)`/`'`
  inside URLs and survives cyclic values; `audit_page` parses comma-joined
  duplicate headers, scans every CSP directive for wildcards, audits
  cookies/forms past the return caps, and dedupes mixed content across
  traffic+DOM; body shapes/discovery/export handle `__proto__`/`constructor`
  keys, batched GraphQL, long-path grouping and GET-with-body fetch
  snippets correctly; CSV export pads ragged rows and neutralizes
  spreadsheet-formula cells; HAR export always carries its one page,
  fits its drop comment inside the cap, and reports encoded/decoded sizes
  separately; `extract_table` handles rowspan, nested tables and
  multi-row headers; CLS is the session-window maximum; `back`/`forward`
  detect same-URL traversals; `replay_request` refuses truncated captured
  URLs, correlates its traffic id reliably (`null`, not `0`, when none
  matches), and resets the tab on outer timeout; `analyze_traffic`
  reports the captured document status on timeout; crawl rebases after a
  start-page redirect, drops over-long links instead of visiting them
  truncated, isolates metadata failures, caps loads at the remaining time
  budget, and re-verifies its size bound on the final result; storage
  reads/writes survive `__proto__` keys and roll back on failure;
  `run_steps` keeps raw-text (and empty) results as strings and records
  steps that fail before dispatch; profile reads open once with
  `O_NOFOLLOW` and failed saves no longer orphan temp files; the SSRF
  block counter counts each blocked request once; `fill_form`'s kind
  check is time-bounded and its classification corrected;
  `load_state`/`save_state` are serialized per session; a wedged page
  recreate no longer strands a tab on a closed page.
- **Validation changes:** `load_state` rejects explicit `null`
  `cookies`/`origins`/`localStorage` and out-of-range cookie `expires`
  before anything is cleared, and merges duplicate normalized origins;
  `add_request_rule` rejects an empty `resourceTypes` array and a
  CR/LF-bearing or empty mock `contentType`; `get_traffic`/
  `wait_for_response` validate `method` as an HTTP token and
  `get_traffic` rejects an empty `resourceType`; `API_KEY` is trimmed
  before validation (a whitespace-only key is refused); a `URL_ALLOWLIST`
  entry that normalizes to empty (e.g. `"."`) is a fatal config error;
  `ALLOWED_HOSTS`/`ALLOWED_ORIGINS` are case/trailing-dot/slash
  normalized; regex urlPatterns drop the `y` flag along with `g`.
- Audit-finding fixes (work bounds): snapshot-diff ancestor marking is
  now a single linear pass (a flat page being emptied no longer rescans
  per line, and diffs over truncated snapshots decline instead of
  reporting a false 0/0); `discover_api` prunes merged body shapes per
  merge (50-key budget) and caps GraphQL operations (100/entry and per
  endpoint) with set-based dedupe; `extract_table` caps expanded
  columns (100), cells and placed characters in-page before anything
  crosses back; `shapeStorageEntries` drops oversize keys and accounts
  bytes incrementally; `buildHar` sizes entries once instead of
  re-serializing per probe (and shrinks its page title under tiny caps,
  reads bodies newest-first under a cumulative budget, and skips
  event-stream bodies); `boundRunSteps` accounts field sizes
  incrementally instead of re-stringifying the payload per round;
  `redactUrlsInText`/`splitSetCookieHeader` are linear on hostile
  trailing-comma/closer runs; the crawl frontier caps retained URL bytes
  and only rebases after same-host (or same-site) redirects.
- Audit-finding fixes (timeouts): `scroll`, `query_elements`,
  `extract_metadata`, `extract_table`, `audit_page`, `get_storage`,
  `set_storage`, crawl extraction/link collection and `pdf` are bounded
  like `evaluate` (mutating calls reset the tab on timeout, reads fail
  clearly); `get_response_body`, HAR body reads and the crawl robots
  load race never-ending streams against a timeout. Performance
  collection caps its in-page observer arrays during the window.
- Audit-finding fixes (correctness): CSP audit follows
  `script-src-elem`/`-attr` and `style-src-elem`/`-attr` fallback chains
  with case-insensitive keywords, and `ALLOW-FROM` no longer counts as
  X-Frame-Options protection; `discover_api` scrubs credential
  assignments nested inside query-param values and collapses dotted
  token/JWT path segments; `emulate` geolocation grants are per-origin
  and revoked on reset/close when no tab retains them; MCP resources no
  longer create a session (peek-only, empty list before first use);
  `run_steps` honours cancellation between steps and placeholders
  `download_file`/`pdf` binary results like screenshots; tool errors
  reduce to their first line; `load_state` validation bounds cookie
  syntax/lengths (SameSite=None requires Secure, ~4KiB/cookie) and
  localStorage entry counts (no per-entry size cap, so a `save_state`
  value round-trips) before anything is cleared; profile opens
  use `O_NONBLOCK` (a planted FIFO is refused, not waited on) and the
  profile directory is tightened to 0700 and verified fail-closed on
  the write paths (reads rely on the files' 0600 mode);
  session-log summaries never record `select_option` values or nested
  credential-named keys, bound retained summary size, and redact error
  URLs before truncation; `upload` decodes incrementally against
  `MAX_UPLOAD_TOTAL_BYTES` with a per-file schema cap; the bundled
  image creates the profile directory node-owned so compose volumes
  initialize writable. The crawl now reports `status`/`contentType`
  from a response that arrived before a load timeout, and shrinks a
  lone first-page record that exceeds a small `MAX_RESPONSE_BYTES`
  instead of truncating its JSON.
- `emulate` with `reset: true` plus fields now applies those fields on
  top of the cleared state instead of discarding them; `fill_form`
  accepts an empty array to clear a multiple `<select>`;
  `set_network_conditions` applies an explicit `cpuSlowdown` on top of
  preset `"none"`; `evaluate` reports an `undefined` result as
  `{result: null}`; the crawl prompt's `maxPages` argument is
  range-checked to 1-50. The bundled compose stack mounts named profile
  volumes (the app services run read-only).

## [1.0.0] - 2026-08-01

### Added

- MCP server over Streamable HTTP exposing browser-automation tools:
  `navigate`, `analyze_traffic`, `get_traffic`, `clear_traffic`, `click`,
  `wait_for_selector`, `get_html`, `screenshot`, plus gated `evaluate` and
  `set_cookies`/`get_cookies`.
- Dual pluggable headless-browser backends — Obscura (generic) and
  CloakBrowser (stealth) — selected per deployment via `CDP_URL`.
- Per-MCP-session `BrowserContext`, page, and traffic-log isolation.
- SSRF guard blocking loopback/private/link-local/CGNAT/multicast/reserved
  addresses, rechecked on every redirect hop, with an optional
  `URL_ALLOWLIST`.
- `x-api-key` authentication with constant-time comparison and per-IP rate
  limiting.
- Bounded resources throughout: traffic ring buffer, POST-body truncation,
  response size caps, session cap, idle-session reaping, `evaluate` timeout
  with page recovery.
- CI workflow (typecheck + unit tests), `SECURITY.md` security policy, and
  `CONTRIBUTING.md` contributing guide.

[Unreleased]: https://github.com/schiz0x00/mcp-browser/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/schiz0x00/mcp-browser/releases/tag/v1.0.0
