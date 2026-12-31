<h1 align="center">mcp-browser</h1>

<p align="center">
  <em>Drive a real headless browser from Claude Code — over MCP, with per-session browser isolation and an SSRF guard.</em>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue.svg">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-streamable%20http-6E56CF">
</p>

---

Two headless browser backends, one MCP server image, exposed to Claude Code
over HTTPS:

- **[Obscura](https://github.com/h4ckf0r0day/obscura)** — generic headless Chrome.
- **[CloakBrowser](https://github.com/CloakHQ/CloakBrowser)** — stealth / anti-detection fingerprinting.

Ask Claude *"use browser-b to visit example.com and analyze the traffic"* and
it routes to the stealth backend. *"use browser-a to screenshot example.com"*
goes to the generic one.

## Architecture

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

Both MCP services run the **same image** against a different `CDP_URL`. Only
Caddy is reachable from outside; the CDP ports never leave the compose
network.

**Every MCP session gets its own `BrowserContext` with its own tabs.**
Each tab has its own traffic log, console buffer, and snapshot refs. Sessions
cannot read each other's pages, cookies, or captured requests — with one
deliberate exception: when persisted profiles are enabled (`ALLOW_COOKIES` +
`PROFILE_DIR`), any session holding the API key can `load_profile` a profile
another session saved, and thereby read that session's cookies and storage
(see the threat model).

## Tools

There are 56 tools by default, 63 when both gates below are on, and 67
when persisted profiles are also enabled (`ALLOW_COOKIES` +
`PROFILE_DIR`). See [`docs/tools.md`](docs/tools.md) for the per-tool
reference: input schema, return shape, and example calls.

**Navigation and interaction**

- `navigate` — go to a URL.
- `back` / `forward` / `reload` — move through browser history or reload the page.
- `wait_for_load_state` — wait for `load`, `domcontentloaded`, or `networkidle`.

**Reading**

- `get_html` — return the current page's HTML, size-capped.
- `extract_text` — return whitespace-normalized visible text for the page or one element.
- `extract_markdown` — convert the page body (or one element) to Markdown.
- `extract_metadata` — return what a page says about itself: description, canonical, Open Graph/Twitter fields, parsed JSON-LD, feeds, icons and headings.
- `extract_table` — extract one table as JSON, CSV or Markdown (header row from `<thead>`/`<th>`, colspan cells repeated).
- `wait_for_text` — wait for text to appear and be visible on the page.

**Snapshot and ref interaction**

- `snapshot` — capture an accessibility-tree snapshot with a stable ref on every addressable node; with `diff: true`, return only what changed since the previous snapshot (new refs, unchanged ancestors as context) instead of the whole tree. Falls back to the full snapshot when there is no previous snapshot, the URL changed, either snapshot was truncated, or the diff would not be smaller.
- `click_ref` — click the element identified by a snapshot ref.
- `type` — type text via real keyboard events, into a ref'd element or at the current focus.
- `fill` — set a form field's value directly, without per-key events.
- `fill_form` — set many form fields from one snapshot in a single call (checkbox/radio, `<select>` and text fields each take the right value shape), optionally clicking a submit ref afterwards.
- `hover_ref` — hover over the element identified by a snapshot ref.
- `scroll` — scroll by ref, to the top/bottom, or by pixel delta; does not invalidate refs (scroll again to trigger lazy-loaded content, then re-snapshot).
- `select_option` — select one or more options in a `<select>` identified by a ref.
- `drag` — drag the element at one ref onto the element at another ref.
- `wait_for_ref` — wait for a ref'd element to attach, appear, hide, or detach.
- `press_key` — press a keyboard key or chord at the currently focused element.

Refs come from `snapshot` and resolve to the exact element, including inside
iframes. Page-changing mutations (click, type, navigate, etc.) invalidate
them — re-snapshot after each such mutation. Tools that only change
session/UI state leave existing refs valid: `hover_ref`, `scroll`,
`set_network_conditions`, `set_dialog_handler`, `clear_traffic`,
`set_cookies`, `load_state`/`load_profile`, `save_profile`/`delete_profile`,
request-rule changes, `crawl` (its temporary tab), tab switches, and the
read-only tools. A navigation inside an iframe alone also invalidates them.

**Selector interaction** (CSS, or any Playwright selector such as `text=...`)

- `click` — click the first element matching a selector, waiting for it to be visible and enabled.
- `wait_for_selector` — wait until an element matching a selector is visible.
- `query_elements` — structured extraction by selector: tag, text, visibility, requested attributes, resolved href/src — no refs needed.

**Traffic and API analysis**

- `analyze_traffic` — navigate to a URL and capture the request/response log plus an aggregated summary.
- `get_traffic` — return the accumulated traffic log, optionally filtered by URL substring, resource type, method, status range, failures, entry id, or MIME type.
- `wait_for_response` — wait until a matching request gets a response (URL substring, optional method/status, `sinceId` to skip already-handled responses) and return its traffic entry.
- `get_response_body` — read one captured response's body by traffic id (UTF-8 text, or base64 under the download cap); bodies are not redacted.
- `export_har` — export a tab's captured traffic as a HAR 1.2 document (optionally with text-like bodies embedded), bounded by dropping oldest entries.
- `discover_api` — reverse-engineer the backend API from captured traffic: templated endpoints (`{id}`/`{uuid}`/`{token}`/`{date}` paths merged), call counts, statuses, request-body shapes (types only), GraphQL operation names, credential-looking query samples redacted.
- `export_request` — render one captured request as a ready-to-run `curl`/`fetch`/`httpie` snippet (shell-quoted; truncated bodies and scrubbed cookies called out in comments).
- `replay_request` — re-send a captured request from inside its page (guard, rules, CORS and the page's cookies apply exactly as for the page itself), with optional method/URL/header/body overrides; truncated captured bodies are refused. Mutating.
- `get_websocket_messages` — a tab's WebSocket connections and the messages sent and received on them, optionally filtered by connection URL or message id; **messages and URLs are not redacted**. At most 100 connections, 500 messages and 4096 bytes per text message are kept per tab.
- `clear_traffic` — reset a tab's traffic log and its WebSocket messages (open sockets stay listed).
- `console_log` — return buffered browser console messages and uncaught page errors for a tab.

**Audits**

- `audit_page` — security/privacy review of the page from its headers, traffic, cookie attributes (never values) and DOM: a score plus findings for CSP/HSTS/cookie/CORS/mixed-content/SRI issues and more.
- `performance_metrics` — Core Web Vitals and load timing (TTFB, FCP, LCP + element, CLS, long tasks, slowest/largest resources, memory) with published good/needs-improvement/poor ratings; unreported fields are null.

**Dialogs**

- `set_dialog_handler` — choose how the session answers JavaScript dialogs (accept/dismiss, prompt text, one-shot `once`); default dismiss, `beforeunload` always accepted.
- `get_dialogs` — return the dialogs a tab showed, with the action taken for each.

**Network control**

- `add_request_rule` / `list_request_rules` / `remove_request_rule` — session-wide context-level rules (max 50): block a request, mock it locally (no network request), or modify its headers and hand it on to the SSRF guard, which still judges the destination. Patterns are Playwright URL globs or `/.../flags` regexes; the Host header (and the Cookie and Set-Cookie headers while `ALLOW_COOKIES` is off) cannot be modified.
- `emulate` — per-tab viewport, color scheme, reduced motion, media, user agent, locale, timezone and geolocation overrides (or `reset`); returns the state in force.
- `set_network_conditions` — per-tab offline/latency/throughput/CPU throttling (individual fields or a `slow-3g`/`fast-3g`/`4g`/`offline`/`none` preset); returns the conditions in force. Does not invalidate refs.

**Workflows**

- `run_steps` — run a known sequence of tools (navigate, wait, click, extract, …) in order, in one call, with a per-step result; image results come back as a placeholder note.

**Tabs**

- `new_tab` — open a new tab, optionally at a URL; the new tab becomes active.
- `list_tabs` — list all open tabs in this session, including page-opened popups.
- `switch_tab` — make a tab active; subsequent tool calls target it.
- `close_tab` — close a tab (the last remaining tab cannot be closed).

**Files**

- `download_file` — return the most recently downloaded file in a tab as base64.
- `upload` — upload in-memory files into a file input identified by a snapshot ref.
- `pdf` — render the current page to a PDF, returned as base64.
- `screenshot` — capture the viewport, a clipped region, the full page, or one ref'd element as an image.

**Crawling**

- `crawl` — bounded breadth-first crawl of a site in one call, in its own temporary tab (active tab and refs untouched; executed page scripts like `navigate`): same-origin by default (or same-site with `sameOrigin: false`), robots.txt honoured, include/exclude substring or `/regex/` filters, politeness delay and time budget, per-page text/markdown/metadata extraction, skipped counts and stop reason, progress notifications when the caller sends a token.

**Sessions and state (gated)**

- `evaluate` — run arbitrary JavaScript in the page. Requires `ALLOW_EVALUATE=true`. Note the two gates are not independent protections: `evaluate` alone can read JS-accessible (non-HttpOnly) cookies via `document.cookie` and all web storage regardless of `ALLOW_COOKIES` (HttpOnly cookie values remain JS-inaccessible) — see the threat model.
- `get_session_log` — this session's activity log: the tool calls that reached a registered handler once a session existed (including `run_steps` steps individually; steps rejected before dispatch are recorded too when a session already exists — schema-invalid direct calls and pre-session failures may be absent) with a redacted argument summary (URLs redacted; cookie/typed/filled/evaluate-script/body/state values never recorded), newest last, bounded by `MAX_SESSION_LOG_ENTRIES` and dropped when the session closes. Not gated, and not an audit trail.
- `set_cookies` — inject cookies into the browser context. Requires `ALLOW_COOKIES=true`.
- `get_cookies` — retrieve all cookies from this session's browser context. Requires `ALLOW_COOKIES=true`.
- `save_state` — export cookies and per-origin localStorage as JSON. Requires `ALLOW_COOKIES=true`.
- `load_state` — restore cookies and localStorage from a `save_state` JSON string (replaces current state; input validated first). Requires `ALLOW_COOKIES=true`.
- `get_storage` — read a tab origin's localStorage/sessionStorage (values capped, result bounded). Requires `ALLOW_COOKIES=true` — storage holds the same session secrets as cookies.
- `set_storage` — set/remove/clear the active tab origin's local/session storage. Requires `ALLOW_COOKIES=true`.
- `save_profile` — save the context's cookies + localStorage as a named server-side profile under `PROFILE_DIR` (atomic write, mode 0600; the state never passes through the model). Requires `ALLOW_COOKIES=true` and `PROFILE_DIR`.
- `load_profile` — restore a named profile through the same validated path as `load_state` (replaces current cookies/storage). Requires `ALLOW_COOKIES=true` and `PROFILE_DIR`.
- `list_profiles` — list profiles (name, saved-at, size, cookie/origin counts — never contents). Requires `ALLOW_COOKIES=true` and `PROFILE_DIR`.
- `delete_profile` — delete a named profile (a symlink at its path is refused). Requires `ALLOW_COOKIES=true` and `PROFILE_DIR`.

Gated tools are **not registered at all** unless their flag is on — the model
never even sees them in the tool list. Profiles deserve a plainer warning:
they are **credentials at rest** — plaintext cookie/localStorage files on
disk, readable through the tools by every client holding the API key. Point
`PROFILE_DIR` at a dedicated volume, not a shared directory. (The bundled
`docker-compose.yml` already mounts separate per-service profile volumes
and pins `PROFILE_DIR` for both app services, so in Docker enabling
`ALLOW_COOKIES=true` also enables the profile tools.)

## Prompts

The server also registers six MCP prompts that package its multi-tool
workflows for clients that surface prompts:

- `analyze-site-traffic` (`url`) — load a page with `analyze_traffic`, surface failures with `get_traffic`, inspect key bodies with `get_response_body`, summarise the backend with `discover_api` and `export_har`.
- `audit-site` (`url`) — load a page once, then chain `audit_page` → `performance_metrics` → `discover_api` into a prioritized written report.
- `fill-and-submit-form` (`url`, `goal`) — navigate, snapshot, `fill_form` from one snapshot, re-snapshot, submit, and report the outcome.
- `extract-page-content` (`url`, `format?`) — metadata plus the page as Markdown (default), text, or HTML.
- `debug-page-errors` (`url`) — `console_log` plus failed requests from `get_traffic`, with an optional screenshot.
- `crawl-site` (`url`, `maxPages?`, `extract?`) — one bounded `crawl` call, then a report of the pages found, what was skipped and why, and where the crawl stopped.

Each prompt names the exact tools and order to use, repeats that page
content is untrusted data, and only mentions gated tools when they are
registered in the current configuration (for example, no prompt tells
the model to call `evaluate` while `ALLOW_EVALUATE` is off).

## Resources

Hosts that surface MCP resources can also read session state without tool
calls (all read-only, bounded and cookie-scrubbed like the tools):

- `browser://tabs` — the `list_tabs` JSON.
- `browser://tab/{tabId}/console` — the tab's console/page-error buffer.
- `browser://tab/{tabId}/traffic` — the tab's traffic summary plus its most recent 50 requests.
- `browser://tab/{tabId}/dialogs` — the tab's dialog log.

The templates enumerate the session's current tabs in `resources/list`.
There is deliberately no snapshot resource: reading one would mint refs as
a side effect of a read. Resource reads are counted in `/metrics`
(`mcp_resource_reads_total`) and logged like tool calls.

## Documentation

| | |
|:--|:--|
| [`docs/tools.md`](docs/tools.md) | Per-tool reference: input schema, return shape, example call. |
| [`docs/architecture.md`](docs/architecture.md) | How Caddy, the two backends, and per-session isolation fit together. |
| [`docs/threat-model.md`](docs/threat-model.md) | STRIDE write-up: what's defended against, what isn't. |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Dev setup, PR process. |

## Quick start — local (stdio, no server)

Point it at a Chrome you started locally, no Docker or DNS. You need
Node ≥ 22.13 and Chrome or Chromium.

```bash
# Linux; the binary may be google-chrome-stable or chromium on your distro.
# macOS: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
google-chrome --headless=new --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)" &
```

Chrome only opens the debugging port for a non-default profile, hence
`--user-data-dir`. Then let your MCP client launch the server — add the
stdio block from [`examples/`](examples/) to its config:

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "mcp-browser@<x.y.z>", "--stdio"],
      "env": { "CDP_URL": "http://127.0.0.1:9222" }
    }
  }
}
```

Replace `<x.y.z>` with an exact, vetted release version before use:
unpinned `npx mcp-browser` executes whatever the latest release is, with
your privileges, on every client start.

The client starts `mcp-browser --stdio` itself and talks to it over
stdin/stdout; run by hand, it just sits waiting for a client. No `API_KEY`
is needed in stdio mode — the auth layer only exists on the HTTP transport.

`http://127.0.0.1:9222` is already the default `CDP_URL`. Prefer the
`http://` form with stock Chrome: it is resolved through Chrome's
`/json/version` endpoint. A bare `ws://host:port` also works, by falling
back to the same discovery after the direct attempt fails.

> [!NOTE]
> `--stdio` is not in the 1.0.0 release. Until a later version is published,
> build a checkout (`corepack enable && pnpm install && pnpm run build`) and
> use `"command": "node", "args": ["/path/to/mcp-browser/dist/cli.js", "--stdio"]`
> in the block above.

> [!IMPORTANT]
> The SSRF guard is on by default, so the browser refuses `localhost` and
> other private addresses. To drive an app on your own machine, add
> `"ALLOW_PRIVATE_IPS": "true"` to the `env` block — and understand that any
> page the browser visits can then reach your local network too.

## Quick start — server (Docker + Caddy + HTTPS)

> [!IMPORTANT]
> DNS (`A`/`AAAA`) must already point `$DOMAIN` at the host before you start,
> or Let's Encrypt provisioning fails and nothing is reachable.

```bash
git clone https://github.com/schiz0x00/mcp-browser.git && cd mcp-browser
cp .env.example .env

# Required config (GNU sed; on macOS use `sed -i ''` or edit .env by hand)
sed -i "s|^API_KEY=.*|API_KEY=$(openssl rand -base64 32)|"   .env
sed -i "s|^DOMAIN=.*|DOMAIN=mcp.example.com|"             .env
sed -i "s|^ACME_EMAIL=.*|ACME_EMAIL=you@example.com|"     .env
sed -i "s|^ALLOWED_HOSTS=.*|ALLOWED_HOSTS=mcp.example.com|" .env

docker compose up -d --build
docker compose logs -f caddy       # watch cert provisioning
```

Verify:

```bash
curl https://mcp.example.com/mcp-a/health   # {"ok":true,"sessions":0}
curl https://mcp.example.com/mcp-b/health
```

`/health`, `/live`, `/ready`, and `/metrics` are unauthenticated on the app
itself. The bundled Caddyfile does not route `/metrics` publicly — it answers
`404` for it — so metrics are only reachable from inside the compose network.

- `/live` — process is up (Kubernetes liveness / systemd).
- `/ready` — the browser backend is connected (Kubernetes readiness /
  load balancers). Returns `503` when the browser backend is disconnected,
  and triggers a rate-limited reconnect attempt. (It reports the CDP
  connection only: a backend that accepts CDP but cannot enable the Fetch
  domain the guard needs passes readiness, and sessions then fail to
  start with that error.)
- `/health` — alias for `/ready`.
- `/metrics` — Prometheus text (tool call counts + latency histogram,
  resource reads, SSRF blocks, rate-limit hits, CDP connection attempts
  — the initial connection included, active sessions, download bytes).

Caddy will not start until both MCP servers report healthy.

Every other request needs the key: a missing or wrong `x-api-key` gets
`401 {"error":"unauthorized"}`, and a client over `RATE_LIMIT_MAX` requests
per window gets `429 {"error":"rate limit exceeded"}` with a `Retry-After`
header. Two further 429 shapes exist: a JSON-RPC batch that exhausts the
budget gets a JSON-RPC error (`429`, code `-32000`, message
`rate limit exceeded`), and more than 8 concurrent POSTs from one IP
(or 16 across all IPs) gets `429 {"error":"too many concurrent requests"}`
with `Retry-After: 1`, refused before the body is parsed. Over HTTP a
session is closed after `SESSION_TTL_MS` without a
request, but never while a tool call is in flight or its event stream is
open (stdio sessions are not reaped; they end with the process).

### Connect Claude Code

```bash
cp .mcp.json.example .mcp.json     # gitignored — it will hold your real key
grep '^API_KEY=' .env              # the key to put in it
```

Edit `.mcp.json`: replace `mcp.example.com` with your domain and
`YOUR_KEY_HERE` with that key.

```json
{
  "mcpServers": {
    "browser-a": {
      "type": "http",
      "url": "https://mcp.example.com/mcp-a/mcp",
      "headers": { "x-api-key": "YOUR_KEY_HERE" }
    },
    "browser-b": {
      "type": "http",
      "url": "https://mcp.example.com/mcp-b/mcp",
      "headers": { "x-api-key": "YOUR_KEY_HERE" }
    }
  }
}
```

Configs for other clients are in [`examples/`](examples/).

## Security posture

Read this before pointing it at anything you care about.

### Enforced by default

| | |
|:--|:--|
| **Auth** | `x-api-key` required over HTTP. Process **refuses to boot** without a key of ≥32 chars, and rejects the `.env.example` placeholder. Constant-time comparison, rate limited per client IP, checked before body parsing. In stdio mode there is no listener and no key. |
| **SSRF guard** | Active when `ALLOW_PRIVATE_IPS=false` (the default) or `URL_ALLOWLIST` is non-empty. One predicate (`checkUrlAllowed` in `src/browser.ts`) allows `http`/`https` only, requires the `URL_ALLOWLIST` host-suffix match when set, and — unless `ALLOW_PRIVATE_IPS` is on — requires the resolved address to not be loopback, private, link-local, CGNAT, multicast, or reserved — including IPv4-mapped IPv6, NAT64, and 6to4 embeddings — blocking cloud metadata (`169.254.169.254`) and the CDP control port. (With `ALLOW_PRIVATE_IPS=true` plus a `URL_ALLOWLIST`, a suffix-matching host resolving to a private address is allowed.) It is checked on the URL a tool was called with, on the first hop of every request of every page, popup, and frame, and on **every redirect hop** via a per-page CDP Fetch session (Playwright's route handler never fires for redirect hops). Page-opened WebSockets go through the same guard by default (`SSRF_GUARD_WEBSOCKETS=true`; the interception replaces the page's native `WebSocket` class, which fingerprinting scripts can detect). Service workers are blocked from registering while the guard is active (`BLOCK_SERVICE_WORKERS=true`) because their requests bypass interception. `URL_ALLOWLIST` applies to everything the browser requests — navigations, redirects, subresources, and WebSockets — not only the navigated URL. |
| **Session and tab isolation** | One `BrowserContext` per MCP session, with multiple tabs per session (popups adopted as tabs). Each tab has its own traffic log, console buffer, snapshot refs, dialog log, and emulation overrides. |
| **Cookie redaction** | Without `ALLOW_COOKIES=true`, the cookie/state tools are not registered and cookie / `set-cookie` header values in captured traffic are replaced by a redaction marker. |
| **Bounded everything** | Per-tab traffic and console buffers, POST-body truncation, response size caps, download/upload caps, tab and session caps, idle session reaping, `evaluate` timeout with page recovery, navigation timeouts, bounded shutdown. |
| **Transport** | DNS-rebinding protection on the MCP transport. An unknown `mcp-session-id` gets `404` (so clients re-initialize), a sessionless non-initialize request gets `400`, and `MAX_SESSIONS` gets `503`. Malformed JSON returns a JSON `400`. Async route errors caught — an unhandled rejection no longer kills the process. |
| **Logging** | Structured JSON via pino, with request id and session id. Tool errors are logged at warn without stack traces. |
| **Container** | Non-root, `cap_drop: ALL`, `no-new-privileges`, read-only root filesystem, memory/CPU limits, `shm_size: 1gb` for Chrome. |

### Known gaps — the honest list

> [!WARNING]
> **`evaluate` and the cookie tools form a [lethal
> trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/).**
> `get_html` pulls attacker-controlled page text into the model's context,
> `evaluate` runs arbitrary JS, and `navigate` is an exfiltration channel.
> They default off for exactly that reason. Turning them on means **any page
> you visit can attempt to drive your browser session.** Only enable against
> sites you trust.

- **DNS rebinding.** The guard resolves a hostname, then Chrome resolves it
  again when it connects. A record that flips between the two can still slip
  through. There is no IP-pinning setting.
- **Cross-site iframe redirect hops.** Requests made by cross-site iframes run
  in out-of-process frames with their own CDP target. Their redirect hops are
  covered only by the first-hop check, not by the per-page redirect guard.
- **A popup's first load.** The per-page guard attaches after a popup starts
  loading, so the redirect chain of its very first load is not seen hop by
  hop. The popup's final URL is re-checked and the popup is closed if it fails.
- **No HTTP cache.** Enabling routing disables Chrome's HTTP cache, so
  `analyze_traffic` always reports a **cold** load — more honest for analysis,
  but not what a returning real user sees.
- **Captured traffic is not scrubbed beyond cookies.** `Authorization`
  headers, request bodies, tokens in URL query strings, and response bodies
  returned by `get_response_body` are returned as the browser sent/received
  them. (`get_response_body` bodies are page content, but they are not
  redacted even without `ALLOW_COOKIES=true`.) The same holds for WebSocket
  messages and URLs from `get_websocket_messages`: they are **not redacted**,
  can contain tokens or private data, and are untrusted page content.
- **Capacity is per session.** `MAX_SESSIONS` × `MAX_TABS` pages can be open
  against one browser backend; size the two for the memory you give it.
- **`ALLOWED_HOSTS` / `ALLOWED_ORIGINS` ship empty.** DNS-rebinding protection
  on the MCP transport is wired on but does not bite until you put your real
  domain in them.
- **Third-party images, unpinned.** `OBSCURA_IMAGE` / `CLOAKBROWSER_IMAGE`
  default to `:latest`. Pin a digest once you have vetted a build — a floating
  tag can drift CDP protocol compatibility out from under `playwright-core`.

## Configuration

Everything is environment-driven: no domain or key is hardcoded, and ports
are environment-driven with documented defaults (`MCP_A_PORT` 3000,
`MCP_B_PORT` 3001) in the Caddyfile, compose file, and source.

**Required:** `API_KEY` · `DOMAIN` · `ACME_EMAIL`

**Feature gates** — all default to the safe value:

| Variable | Default | Effect |
|:--|:--|:--|
| `ALLOW_EVALUATE` | `false` | Registers the `evaluate` tool (arbitrary JS). Alone it already exposes non-HttpOnly cookies and web storage to page JS, regardless of `ALLOW_COOKIES`. |
| `ALLOW_COOKIES` | `false` | Registers the cookie/state tools (and, with `PROFILE_DIR`, the profile tools), and stops redacting cookie headers in captured traffic. |
| `ALLOW_PRIVATE_IPS` | `false` | Allows private/loopback addresses. The SSRF guard stays active while this is `false`, or whenever `URL_ALLOWLIST` is non-empty. |
| `URL_ALLOWLIST` | *(empty)* | Comma-separated host suffixes the browser may reach — navigations, redirects, subresources, and WebSockets alike. |
| `SSRF_GUARD_WEBSOCKETS` | `true` | Routes page-opened WebSockets through the SSRF guard. Replaces the page's native `WebSocket` class, which fingerprinting scripts can detect. |
| `BLOCK_SERVICE_WORKERS` | `true` | Blocks service worker registration while the guard is active, since their requests bypass interception. |

<details>
<summary><b>Full variable reference</b></summary>

| Variable | Default | Purpose |
|:--|:--|:--|
| `API_KEY` | *(required over HTTP)* | Shared secret clients send as `x-api-key`. Must be at least 32 characters and not the `.env.example` placeholder; the process refuses to boot otherwise. Not needed in stdio mode. |
| `PORT` | `3000` | App listen port, 1–65535 (compose overrides per service). |
| `MCP_TRANSPORT` | `http` | `http` (Streamable HTTP on `PORT`, behind `API_KEY`) or `stdio` (one client over stdin/stdout, no listener, no key — same as `--stdio`). |
| `LOG_LEVEL` | `info` | pino log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`. |
| `CDP_URL` | `http://127.0.0.1:9222` | CDP endpoint of the browser backend. An `http(s)://` URL is resolved through the backend's `/json/version` endpoint (what stock Chrome requires); a `ws(s)://` URL is used as the browser WebSocket directly, and a bare `ws://host:port` that fails falls back to `http` discovery. |
| `CDP_CONNECT_TIMEOUT_MS` | `15000` | How long to wait per CDP endpoint attempt before giving up on it (a bare `ws://` URL tries the direct WebSocket first, then `http` discovery, so the worst case is ~2× this value). |
| `TRUST_PROXY` | `false` | Honor `X-Forwarded-For` for client-IP attribution. The app's own default is `false`; `docker-compose.yml` sets it to `true` for both app services because the bundled Caddyfile overwrites that header with the real peer address. |
| `ALLOWED_HOSTS` | *(empty)* | Host header allowlist. Empty accepts any Host. |
| `ALLOWED_ORIGINS` | *(empty)* | `Origin` header allowlist for browser-based clients. Empty: `Origin` is not checked. |
| `MAX_TRAFFIC_ENTRIES` | `1000` | Per-tab traffic log size. |
| `MAX_POST_BODY_BYTES` | `4096` | How much of each captured request body is kept. |
| `MAX_CONSOLE_EVENTS` | `500` | Console/page-error events retained per tab for `console_log`; oldest are dropped past this. |
| `MAX_SESSION_LOG_ENTRIES` | `500` | Tool calls retained per session in the in-memory `get_session_log` activity log; oldest are dropped past this. |
| `PROFILE_DIR` | *(unset)* | Directory for persisted profiles (`save_profile`/`load_profile`/`list_profiles`/`delete_profile`, also requiring `ALLOW_COOKIES=true`). Unset disables the tools. Files are plaintext credentials (0600 files; the directory is tightened to 0700 on write paths) shared by every client holding the API key — mount a dedicated volume. |
| `MAX_PROFILES` | `50` | Maximum number of persisted profiles in `PROFILE_DIR`. |
| `MAX_PROFILE_BYTES` | `2097152` | Maximum size of one persisted profile file, in bytes. |
| `MAX_RESPONSE_BYTES` | `1048576` | Cap on any text payload returned to the model: HTML, extracted text/Markdown, snapshots, traffic logs, `evaluate` results. |
| `MAX_BODY_MEASURE_BYTES` | `262144` | Above this, a size measured by reading a response body is discarded rather than reported (both `sizeBytes` and `decodedSizeBytes` are omitted). `0` disables body-read size reporting. |
| `MAX_DOWNLOAD_BYTES` | `10485760` | Cap on any binary payload returned to the model (`download_file`, `screenshot`, `pdf`). |
| `MAX_UPLOAD_TOTAL_BYTES` | `10485760` | Cap on total decoded bytes across all files in one `upload` call. |
| `MAX_DOWNLOADS` | `20` | Downloaded files kept per session; the oldest is deleted first. |
| `MAX_TABS` | `20` | Open tabs per session, including popups pages open themselves (during a `load_state` restore, arriving pages are parked up to `MAX_TABS` + 8 and adopted under this cap when the restore ends). |
| `EVAL_TIMEOUT_MS` | `5000` | `evaluate` timeout; the tab is reset to a blank page on expiry. |
| `NAV_TIMEOUT_MS` | `30000` | Navigation timeout. |
| `SESSION_TTL_MS` | `1800000` | Idle session reaping threshold (HTTP mode only; a stdio session lives for the life of the spawned process). |
| `MAX_SESSIONS` | `50` | Hard cap on concurrent sessions. |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Forced exit if graceful shutdown stalls (max 600000). With the bundled compose stack, keep this well under its 20s `stop_grace_period`, or Docker will SIGKILL the app mid-shutdown. |
| `RATE_LIMIT_MAX` | `600` | Requests per IP per window, across *all* MCP traffic. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window. |
| `RATE_LIMIT_MAX_IPS` | `10000` | LRU cap on distinct client IPs tracked for rate limiting. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(unset)* | Optional OpenTelemetry OTLP/HTTP endpoint. Only takes effect if the OpenTelemetry Node SDK packages are installed alongside — they are not dependencies of this package. |

Deployment variables used by `docker-compose.yml` and the Caddyfile (not by
the app itself):

| Variable | Default | Purpose |
|:--|:--|:--|
| `DOMAIN` | *(required)* | Public domain Caddy serves and requests a Let's Encrypt certificate for. |
| `ACME_EMAIL` | *(required)* | Contact email for Let's Encrypt expiry/revocation notices. |
| `MCP_A_PORT` / `MCP_B_PORT` | `3000` / `3001` | Internal service ports, fed to both the app and Caddy. |
| `OBSCURA_IMAGE` · `CLOAKBROWSER_IMAGE` · `CADDY_IMAGE` | `:latest` | Image pins. Pin an exact tag or digest once you have vetted a build. |
| `OBSCURA_DIGEST` · `CLOAKBROWSER_DIGEST` · `CADDY_DIGEST` | *(unset)* | Optional `@sha256:...` digest appended to the matching image ref. |

</details>

> [!NOTE]
> Persisted profiles in Docker: `docker-compose.yml` already mounts a
> dedicated profile volume per app service (`mcp_profiles` /
> `mcp_cloak_profiles`, kept separate so the two backends don't share
> credentials) and pins `PROFILE_DIR=/var/lib/mcp-browser/profiles` in
> the service environment (overriding any `.env` value). So in the
> bundled deployment, `ALLOW_COOKIES=true` alone also enables the
> profile tools — treat those volumes as credential stores (directory
> `0700`, files `0600`).

## CLI

The entrypoint is `src/cli.ts`:

| Flag | Effect |
|:--|:--|
| `--config <path>` | Load a YAML config overlay. |
| `--print-config` | Print the resolved config (with `API_KEY` redacted) and exit. |
| `--validate-config` | Load the config and exit `0` if valid, non-zero on error. |
| `--stdio` | Use the stdio transport instead of HTTP (also: `MCP_TRANSPORT=stdio`). |
| `-v`, `--version` | Print the version and exit. |
| `-h`, `--help` | Show usage and exit. |

Config precedence: CLI flags first, then environment variables, then the
`--config` YAML file — which only fills in keys that are not already set in
the environment. So `--stdio` overrides everything, the environment is
authoritative for every config key, and the YAML overlay only supplies unset
keys.

`--print-config` and `--validate-config` load the same configuration the
server would, so over HTTP they need a valid `API_KEY` too (or add `--stdio`).

The file is a flat map of environment variable names to scalar values —
see [`examples/config.example.yaml`](examples/config.example.yaml). An
environment variable set to the empty string counts as unset. A key
that is not a known variable is an error rather than being ignored, so a
typo cannot silently leave a restriction off. An empty file is fine.

## Development

```bash
corepack enable        # once: provides the pnpm version pinned in package.json
pnpm install
pnpm run lint          # tsc --noEmit + eslint + prettier --check
pnpm test              # unit + HTTP-layer tests, no browser
pnpm run e2e           # real Chromium, end to end
pnpm run format        # prettier --write
pnpm run gen:tool-docs # regenerate docs/tools.generated.md
```

Node ≥ 22.13 (required by the pinned `pnpm@11.2.2`).

Tests are `node:test` + `node:assert` — no test framework. `pnpm test` runs
the unit tests in `src/selftest.ts` and `src/*.test.ts` plus the HTTP-layer
tests; none of them launch a browser or touch the network. `pnpm run e2e`
runs the browser tests in `src/e2e/*.test.ts` against a real Chromium,
including navigation, snapshot/refs (iframes included), tabs/popups,
downloads and uploads, crawl, profiles, resources, workflows, the request
guard (redirects, subresources, WebSockets, service workers), the cookie
gate, `evaluate` timeout recovery, the idle-session reaper, browser
reconnect, and the stdio transport. It needs
a browser install first:

```bash
pnpm exec playwright install chromium   # add --with-deps on a bare Linux box
```

Set `E2E_BROWSER_CHANNEL=chrome` to use an installed Google Chrome instead.
CI fails if `docs/tools.generated.md` is stale, so run
`pnpm run gen:tool-docs` after changing any tool.

## Before you trust it

The server has been tested end to end against real Chromium (`pnpm run e2e`).
What has **not** been verified is the behaviour of the third-party Obscura and
CloakBrowser images behind the bundled compose stack. Before trusting those:

1. **CDP `Fetch` support.** The redirect guard pauses requests through the
   CDP `Fetch` domain, and a session refuses to start if the backend cannot
   do that. Stock Chrome can; confirm Obscura and CloakBrowser do.
1. **Browser healthchecks** assume a `/json/version` endpoint exists and that
   `wget` or `curl` is present in those images. Adjust the healthcheck path
   if an image does not expose it.
2. **`read_only: true` + `tmpfs: /tmp`** on the browser containers. Check
   which writable paths each image actually needs and extend the tmpfs mounts
   if Chrome fails to start or sheds state.
3. **Stealth survives context isolation.** Per-session isolation uses a fresh
   `BrowserContext` over CDP. CloakBrowser's fingerprint patching may only
   apply to its *default* context, and a fresh one could silently lose the
   anti-detection that is the entire point of `mcp-b`. Point `browser-b` at a
   fingerprint checker and confirm.
4. **`SSRF_GUARD_WEBSOCKETS=true` is detectable on the stealth backend.** The
   guard replaces the page's native `WebSocket` class, which a fingerprinting
   script can spot. That trade-off is inherent to guarding WebSockets there.

## License

MIT — see [LICENSE](LICENSE).
