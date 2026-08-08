# Architecture

`mcp-browser` exposes headless-browser automation to an MCP client (Claude
Code) over HTTP. The same server image is deployed twice, each instance
paired with a different browser backend over the Chrome DevTools Protocol
(CDP): one generic, one built for stealth. A single Caddy reverse proxy
terminates TLS and is the only thing reachable from outside the host.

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
network only. Caddy's own healthcheck depends on both MCP services'
`/health` reporting healthy before it starts routing.

**mcp-browser service.** The Node/Express/MCP application in `src/`.
Deployed twice under different compose service names (`mcp-browser` /
browser-a, `mcp-cloak` / browser-b) from the *same image* — the two
instances differ only in the `CDP_URL` they're given. Owns: API-key auth,
per-IP rate limiting, the MCP Streamable HTTP transport, the per-session
browser registry, and the SSRF guard.

**Browser backends.** [Obscura](https://github.com/h4ckf0r0day/obscura)
(generic headless Chrome) and
[CloakBrowser](https://github.com/CloakHQ/CloakBrowser) (stealth /
anti-detection fingerprinting), pulled as `OBSCURA_IMAGE` /
`CLOAKBROWSER_IMAGE`. Each exposes a CDP endpoint that only the paired
mcp-browser instance talks to.

**CDP (Chrome DevTools Protocol).** The wire protocol between mcp-browser
and its backend. `playwright-core`'s `chromium.connectOverCDP(config.cdpUrl)`
opens one shared `Browser` connection per process
(`src/browser.ts` `getBrowser`, ~lines 196-210), reused across every MCP
session on that instance; a promise held in `connectPromise` prevents two
concurrent callers from racing a double-connect.

## Session model

Every MCP session gets its own Playwright `BrowserContext`, `Page`, and
traffic log — never shared with another session. `createSession`:

```ts
// src/browser.ts:534-541
async function createSession(sessionId: string): Promise<BrowserSession> {
  const browser = await getBrowser();
  const context = await browser.newContext();
  const page = context.pages()[0] ?? (await context.newPage());
  const session = new BrowserSession(sessionId, context, page);
  sessions.set(sessionId, session);
  return session;
}
```

Sessions are created lazily, on the first tool call for a given session id
(`getSession`, `src/browser.ts:543-561`), behind a per-session-id promise
mutex so two concurrent tool calls for a brand-new session can't race into
two separate contexts. If the shared `Browser` connection has dropped and
been re-established since a session's context was opened, that context is
dead; `getSession` detects this (`isBrowserConnected()`) and transparently
recreates it.

Sessions are torn down on: transport close (`transport.onclose` →
`closeSession`, `src/server.ts:361-367`), idle-TTL expiry (`SESSION_TTL_MS`,
default 30 minutes, reaped every 60s — `src/server.ts:407-422`), or process
shutdown (`shutdown()`, `src/browser.ts:570-577`). New session creation is
refused once `MAX_SESSIONS` (default 50) concurrent sessions exist
(`src/server.ts:340-347`).

## HTTP transport

MCP's Streamable HTTP transport (`StreamableHTTPServerTransport` from
`@modelcontextprotocol/sdk`), one instance per session, keyed by the
`mcp-session-id` header:

- **`POST /mcp`** — if the request carries an `mcp-session-id` matching a
  live transport, it's reused. Otherwise, if the body is an MCP
  `initialize` request, a new session id (`randomUUID()`) and transport are
  minted (rejected with `503` if `MAX_SESSIONS` is already reached).
  Anything else gets `400 No valid session`. (`src/server.ts:330-380`)
- **`GET /mcp`** — the transport's SSE stream, resolved by the same header.
- **`DELETE /mcp`** — explicit session teardown, same header.
  (`src/server.ts:382-399`)

The transport has `enableDnsRebindingProtection: true`, with `allowedHosts`
/ `allowedOrigins` sourced from `ALLOWED_HOSTS` / `ALLOWED_ORIGINS` (both
empty by default — see [threat-model.md](threat-model.md#known-gaps)).

Auth (`x-api-key`, constant-time compare) and rate limiting run as Express
middleware *before* `express.json()` body parsing (`src/server.ts:294-308`),
so an unauthenticated or rate-limited caller never gets a JSON-parse pass
spent on their request.

## Traffic capture pipeline

`attachListeners` (`src/browser.ts:347-392`) wires four Playwright page
events into the session's bounded traffic ring buffer
(`MAX_TRAFFIC_ENTRIES`, default 1000 — oldest entries drop first). It's
attached per-`Page`, and reattached whenever `evaluate`'s timeout path
replaces a wedged page with a fresh one.

1. **`request`** — records id, method, url, resourceType, request headers,
   and a truncated `postData` (capped at `MAX_POST_BODY_BYTES`). Stored in a
   `WeakMap<Request, TrafficEntry>` keyed by the live Playwright `Request`
   object, and pushed onto the ring buffer.
2. **`response`** — fills in status, statusText, response headers, MIME
   type, and a best-effort `sizeBytes`: `content-length` header when
   present; otherwise a bounded body read, and only for text-like
   content-types (`measureResponseSize`, `src/browser.ts:247-265`) — never
   for images/video/fonts/downloads, and discarded (reported as unknown)
   above `MAX_BODY_MEASURE_BYTES` rather than kept.
3. **`requestfinished`** — fills in `timingMs` from Playwright's request
   timing and `finishedAt`.
4. **`requestfailed`** — records the failure's `errorText`.

`get_traffic` reads the accumulated log (optionally filtered);
`analyze_traffic` clears it, navigates, waits `settleMs` for late async
requests, and returns the log plus a summary (`summarize`,
`src/browser.ts:493-525`). Both cap what's returned to the model via
`boundedTraffic` (`src/server.ts:40-56`), which halves the shown slice until
the serialized payload fits `MAX_RESPONSE_BYTES`.

## Backend selection via `CDP_URL`

The only thing that differs between the two deployed instances of the image
is one env var: `CDP_URL` (default `ws://127.0.0.1:9222`,
`src/config.ts:72`). In compose, the browser-a instance points at Obscura's
CDP port and browser-b at CloakBrowser's, both on the internal network only.
The application has no backend-specific logic — "use browser-a" vs.
"use browser-b" is a choice made at the MCP-client level (two separate
entries in `.mcp.json`, see the
[README Quick start](../README.md#connect-claude-code)), not inside this
codebase.
