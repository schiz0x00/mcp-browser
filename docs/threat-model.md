# Threat model

A STRIDE-style write-up of what `mcp-browser` defends against, and what it
doesn't. Pairs with [`SECURITY.md`](../SECURITY.md) (how to report a real
finding) and [`architecture.md`](architecture.md) (how the pieces fit).

## Assets

- **Browser session state** — cookies and storage inside a session's
  `BrowserContext`. Read/write access requires `ALLOW_COOKIES=true`.
- **Captured traffic** — the request/response log (headers, truncated
  bodies, timing) accumulated per session.
- **The API key** (`API_KEY`) — the single bearer credential gating every
  `/mcp` request.
- **The host machine** — the VPS running the containers. A browser backend
  or the app itself getting a foothold here is the worst-case outcome.
- **Tenant isolation** — the guarantee that one MCP session cannot observe
  another session's page, cookies, or captured traffic.

## Actors

- **Legitimate MCP client** — Claude Code (or any MCP client) holding a
  valid `x-api-key`.
- **Attacker via prompt injection in fetched page content** — any page the
  browser visits can contain text aimed at the model reading it back
  through `get_html`, `analyze_traffic`, or a screenshot.
- **Attacker via direct HTTP to `/mcp`** — anyone who can reach the
  Caddy-fronted port, with or without a valid key (brute force, leaked key,
  or hitting the pre-auth surface).
- **Malicious or compromised third-party image** — `OBSCURA_IMAGE`,
  `CLOAKBROWSER_IMAGE`, or `CADDY_IMAGE`, all pulled at `:latest` by default
  (see [Known gaps](#known-gaps)).

## Threats and mitigations

| STRIDE | Example | Mitigation | Where |
|:--|:--|:--|:--|
| **Spoofing** | Calling `/mcp` without, or with a forged, credential. | `x-api-key` required on every route but `/health`; process refuses to boot without a key ≥32 chars and rejects the `.env.example` placeholder. | `src/config.ts:53-63` (`loadApiKey`), `src/server.ts:296-306` (auth middleware) |
| **Tampering** | Timing side-channel on the key comparison to recover it byte-by-byte. | Both sides hashed to a fixed-length digest first, then compared with `timingSafeEqual` — a length mismatch can't itself leak the key's length. | `src/server.ts:286-292` (`safeEqual`) |
| **Repudiation** | No record of which session did what. | Best-effort only: every lifecycle event (session reap, close failure, route error, shutdown) is logged with the session id via `console.*`. No structured or persistent audit trail yet. | `src/server.ts:365`, `:375`, `:413` |
| **Information Disclosure** | Session A reads session B's cookies/traffic; the browser reaches internal services or cloud metadata; a response leaks more than intended. | Per-session `BrowserContext`/page/traffic, never shared; SSRF guard blocking loopback/private/link-local/CGNAT/multicast/reserved ranges (including the CDP control port and `169.254.169.254`), rechecked on every redirect hop; response/body size caps. | `src/browser.ts:534-541` (session isolation), `:126-163` + `:295-316` (SSRF guard), `config.maxResponseBytes`/`maxPostBodyBytes`/`maxBodyMeasureBytes` |
| **Denial of Service** | Flood of sessions, requests, or a wedged page exhausts memory/CPU. | Per-IP rate limiting, hard session cap, idle-session reaping, `evaluate` timeout with automatic page recovery, navigation timeout, bounded traffic ring buffer, bounded shutdown. | `src/server.ts:272-284` (`rateLimited`), `config.maxSessions`/`sessionTtlMs`, `src/browser.ts:424-447` (`evaluate` timeout), `config.navTimeoutMs`, `config.maxTrafficEntries` |
| **Elevation of Privilege** | Using the browser as a pivot to reach the internal network, the CDP port itself, or drive JS/cookie capabilities that weren't opted into. | SSRF guard blocks private/reserved address ranges by default (`ALLOW_PRIVATE_IPS=false`); `evaluate` and the cookie tools are not registered — not merely disabled — unless their gate is explicitly turned on. | `src/browser.ts:71-106` (`BLOCKED_IPS`), `src/server.ts:188`, `:212` |

## The lethal trifecta

`src/server.ts:183-187`:

> Lethal-trifecta risk: get_html/analyze_traffic pull attacker-controlled
> page content into the model's context. If `evaluate` is also enabled, a
> prompt injection hidden in that content could induce the model to run
> arbitrary JS in the page, and (with cookies also enabled) read session
> cookies and exfiltrate them via `navigate`. Both gates default to off.

The three ingredients of Simon Willison's
["lethal trifecta"](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)
are all present in this tool surface once every gate is opened:

1. **Exposure to untrusted content** — `get_html`, `analyze_traffic`, and
   `screenshot` all put attacker-controlled page content in front of the
   model.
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

## Known gaps

- **DNS rebinding.** The SSRF check resolves the hostname, Chrome resolves
  it again when it actually connects; a record that flips address between
  those two lookups can still slip through. The redirect-chain recheck
  (`installSsrfGuard`, `src/browser.ts:295-316`) narrows the window to
  per-navigation-hop instead of once at the start, but doesn't close it —
  that needs pinning the resolved IP for the request.
  (`src/browser.ts:165-182`)
- **No HTTP cache on `analyze_traffic`.** The redirect guard is a Playwright
  route handler, and enabling routing disables Chrome's cache — every
  `analyze_traffic` call is a cold load. More honest for traffic analysis,
  not representative of a returning visitor.
- **`ALLOWED_HOSTS` / `ALLOWED_ORIGINS` ship empty.** The transport's
  DNS-rebinding protection is wired on but toothless until the operator
  populates these with the real domain.
- **Third-party images, unpinned.** `OBSCURA_IMAGE` / `CLOAKBROWSER_IMAGE`
  default to `:latest`; a floating tag can drift CDP protocol compatibility
  out from under `playwright-core` without warning.
- **Never run end-to-end.** Test coverage is unit-level (SSRF predicate,
  traffic ring buffer, truncation, config parsing, rate-limit window).
  Nothing has exercised a real browser session through this code yet.

## Out of scope

Anything that requires the operator to have opted into it. `ALLOW_EVALUATE`,
`ALLOW_COOKIES`, and `ALLOW_PRIVATE_IPS` all default to `false` and are
documented as dangerous; turning one on and then reaching the capability it
grants is the feature working as designed, not a vulnerability. Mirrors
[`SECURITY.md`](../SECURITY.md#scope).
