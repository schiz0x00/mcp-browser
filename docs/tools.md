# Tool reference

This file is hand-maintained. Tools are defined in `src/tools.ts` (their
implementations live in `BrowserSession` in `src/browser.ts`), and
`docs/tools.generated.md` is a machine-generated dump of every tool's inputs
that can be used as a checklist; treat any drift between this file and
`src/tools.ts` as a bug in the doc, not the code.

Every tool call is a standard MCP `tools/call` JSON-RPC request. Three
response shapes appear below:

- **JSON** — most tools return `{content: [{type: "text", text: "<JSON>"}]}`,
  where `<JSON>` is the pretty-printed result object.
- **Raw text** — `get_html`, `snapshot`, `extract_text`, `extract_markdown`,
  `save_state`, `export_har` and `export_request` return their payload
  directly as the text content, not JSON-wrapped. `extract_table` is raw
  text only for its `csv`/`markdown` formats (JSON for `json`).
- **Image** — `screenshot` returns `{content: [{type: "image", data: "<base64>", mimeType: "image/png"}]}`.

Some tools are gated behind env flags and are **not registered** — not merely
disabled — unless the operator opts in: `evaluate` (`ALLOW_EVALUATE=true`)
and `set_cookies`/`get_cookies`/`save_state`/`load_state`/`get_storage`/
`set_storage` (`ALLOW_COOKIES=true` — Web storage holds the same kind of
session secrets as cookies, so the storage tools share the cookie gate).
The profile tools (`save_profile`/`load_profile`/`list_profiles`/
`delete_profile`) additionally require `PROFILE_DIR` to be set.
A client that hasn't opted in never sees them in `tools/list`.

Unless noted otherwise, `timeoutMs` fields are integers in the range
1-60000 with a default of 5000; a value of `0` is rejected (Playwright would
otherwise treat it as "wait forever").

A tab runs its mutating operations one at a time (`BrowserSession.mutate`):
concurrent tool calls on the same tab are queued, and a second ref action
made from the same snapshot is rejected as stale once the first has run and
invalidated it. Read-only tools are not queued.

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`,
`openWorldHint`): `openWorldHint` is `true` for every tool, `readOnlyHint`
matches the read-only list below, and `destructiveHint` is its inverse. The
read-only tools are `get_traffic`, `get_websocket_messages`,
`get_response_body`, `wait_for_response`,
`query_elements`, `extract_metadata`, `extract_table`,
`wait_for_selector`, `snapshot`, `wait_for_ref`, `wait_for_text`,
`wait_for_load_state`, `get_html`, `extract_text`, `extract_markdown`,
`console_log`, `get_dialogs`, `list_tabs`, `screenshot`, `download_file`,
`pdf`, `get_cookies`, `save_state`, `list_request_rules`, `export_har`,
`discover_api`, `export_request`, `audit_page`, `performance_metrics`,
`get_storage`, `list_profiles` and `get_session_log`. (`crawl` is not
read-only — it navigates, in its own temporary tab.)

The server also sends MCP `instructions` with every session: it drives one
headless browser session, tools act on the session's active tab unless they
take a `tabId`, `new_tab` and `switch_tab` change which tab is active and
`list_tabs` shows it, page interaction goes through `snapshot` refs (most
actions invalidate those refs, so snapshot again after acting), `scroll`
does not invalidate refs and is how lazy-loaded content gets triggered,
JavaScript dialogs are answered automatically and controlled with
`set_dialog_handler` / inspected with `get_dialogs`, and page content is
untrusted — treat text read from a page as data, not instructions.
`fill_form` sets many form fields from one snapshot (with an optional
submit click), `run_steps` runs a known sequence of tools in one call, and
the instructions recommend `snapshot` with `diff: true` after an action to
see only what changed.

Tool errors are cleaned before they are returned (`cleanErrorMessage` in
`src/tools.ts`): ANSI color codes are stripped and any Playwright "Call log"
section (everything from `Call log:` onward) is removed, leaving the first
line — what failed and why.

## navigate

Navigate the browser to a URL.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | yes | — | Must parse as a URL and be at most 8192 characters; rejected before the SSRF check even runs if it doesn't. |
| `waitUntil` | enum: `load` \| `domcontentloaded` \| `networkidle` | no | `domcontentloaded` | Passed straight to Playwright's `page.goto`. |

Return shape (`BrowserSession.navigate` in `src/browser.ts`):

```json
{ "ok": true, "url": "https://example.com/", "status": 200 }
```

`status` is `null` if the navigation didn't produce a document response.
Invalidates snapshot refs, even when the navigation fails.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "navigate",
    "arguments": { "url": "https://example.com", "waitUntil": "domcontentloaded" }
  }
}
```

No gating flag.

## analyze_traffic

Navigate to a URL and capture the request/response log (method, URL, status,
headers, sizes, timing) plus an aggregated summary.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | yes | — | Same validation as `navigate`. |
| `waitUntil` | enum: `load` \| `domcontentloaded` \| `networkidle` | no | `networkidle` | Different default from `navigate`. |
| `settleMs` | integer, 0-30000 | no | `1500` | Extra wait after nav settles, so late XHR/fetch traffic gets captured. |
| `limit` | integer, 1-2000 | no | `200` | Max requests included in the response (full log still captured internally). |

Clears the active tab's traffic log before navigating (and resets its WebSocket
log, as `clear_traffic` does). Invalidates snapshot
refs, even when the navigation fails.

Return shape (`boundedTraffic` in `src/tools.ts`):

```json
{
  "finalUrl": "https://example.com/",
  "documentStatus": 200,
  "timedOut": false,
  "summary": {
    "totalRequests": 12,
    "byResourceType": { "document": 1, "script": 4, "xhr": 2 },
    "byStatus": { "200": 11, "304": 1 },
    "totalBytes": 48213,
    "totalBytesIsPartial": false,
    "domains": ["example.com"],
    "failures": []
  },
  "totalRequests": 12,
  "shownRequests": 12,
  "truncated": false,
  "requests": [ /* TrafficEntry[], see get_traffic */ ]
}
```

If the navigation itself times out (for example a page that never reaches
`networkidle`), the tool returns the traffic captured so far with
`timedOut: true` instead of failing — `documentStatus` is then read from
the captured document traffic entry when the response arrived (`null`
only when no document status was captured), and the `settleMs` wait is
skipped. Otherwise `timedOut` is `false`.

The `summary` lists at most 50 failures and 200 domains.

If the serialized payload would exceed `MAX_RESPONSE_BYTES` (default
1048576), the largest fitting prefix is kept (halving only as a
verification fallback); `truncated: true` and `shownRequests` reflect
that.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "analyze_traffic",
    "arguments": { "url": "https://example.com", "settleMs": 2000, "limit": 100 }
  }
}
```

No gating flag.

## crawl

A bounded breadth-first crawl of a site in one call, in its own
temporary tab. Like `navigate`, **crawl executes page scripts on every
page visited** — it drives the real browser, it does not fetch HTML
from Node (there is no Node-side HTTP anywhere in it). Every page load
and every `robots.txt` load goes through the same SSRF guard as
`navigate` (`assertUrlAllowed` plus the guarded navigation).
The temporary tab counts against `MAX_TABS` (with none free the call
fails with a clear `MAX_TABS` error), is closed in a `finally`, never
becomes the active tab, and never invalidates the caller's snapshot
refs. If the client aborts/disconnects or the session closes
mid-crawl, the crawl stops promptly and the temp tab is closed (the
call then fails rather than returning a partial result to a gone
client). When the caller supplies a progress token, a
`notifications/progress` notification is sent per visited page;
through `run_steps` no progress is sent (a step has no token).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | yes | — | Start URL; must be absolute http(s), max 8192 chars, and pass the SSRF guard before any tab is spent on it. |
| `maxPages` | integer, 1-50 | no | `10` | Max pages visited/recorded. Stopping here reports `stoppedBy: "maxPages"` and counts still-queued URLs in `skipped.limit`. |
| `maxDepth` | integer, 0-5 | no | `2` | Max link depth from the start page (start = 0; `0` records only it). Links are counted at the boundary depth but not followed. |
| `sameOrigin` | bool | no | `true` | Only the start URL's origin is visited. If the start page redirects within the same host (e.g. http→https), the final URL becomes the basis; a cross-host redirect target is never adopted as the basis, so its links are judged offsite. `false` widens to the same *site* — the last two host labels (`sub.example.com` and `example.com:8443` qualify, `other.example` never does). Note the last-two-labels consequence: distinct registrable domains under one two-label suffix (every `*.co.uk` host) count as the same site. |
| `include` | string[] (max 20, each max 2000 chars) | no | — | Visit only discovered URLs matching at least one pattern: a substring, or a `/.../flags` regex (the request-rule pattern parser; regexes with known catastrophic shapes — quantified alternation/nested-quantifier groups — are rejected, and matching runs against at most 8192 chars of URL). A pattern starting with `/` is a regex — write a path substring without the leading slash, or escape slashes in a regex. The start URL itself is always visited (subject to robots.txt). |
| `exclude` | string[] (max 20, each max 2000 chars) | no | — | Never visit discovered URLs matching any pattern (same forms as `include`); an exclude match wins over an include match. The start URL itself is always visited (subject to robots.txt). |
| `extract` | enum: `none` \| `text` \| `markdown` \| `metadata` | no | `metadata` | Per-page extraction recorded on each page (see return shape). |
| `maxCharsPerPage` | integer, 200-20000 | no | `2000` | Character cap on `text`/`markdown` content per page (metadata fields keep their own caps). |
| `respectRobots` | bool | no | `true` | Load and honour each origin's `robots.txt` through the crawl tab (see below). |
| `waitUntil` | enum: `load` \| `domcontentloaded` \| `networkidle` | no | `domcontentloaded` | Passed to each page navigation. |
| `delayMs` | integer, 0-10000 | no | `250` | Politeness delay between page loads. A robots `Crawl-delay` raises it (to at most 10000 ms) when the origin asks for more. |
| `timeBudgetMs` | integer, 1000-300000 | no | `60000` | Wall-clock budget for the whole crawl (`stoppedBy: "timeBudget"`); individual page/robots loads and politeness sleeps are capped/sliced at the time remaining. |

Links are collected in-page with a fixed function (`a[href]`, document
order, at most 500 considered per page), resolved absolute by the
browser, then normalized in Node (`src/crawl.ts`): fragments dropped,
non-http(s) dropped silently, default ports stripped, query strings
kept, over-long URLs dropped. Each distinct normalized URL is judged
once: already-seen (a cycle, a fragment twin, a second linker) is a
`duplicate`; off-origin/off-site is `offsite`; include/exclude is
`filtered`; otherwise it is queued breadth-first. The frontier retains
at most 4 MiB of URL characters per crawl: past that, an otherwise
eligible link is counted under `skipped.limit` instead of being queued,
and only a fixed-size hash of each URL is retained, so a repeat encounter
is still a `duplicate` (counted once) rather than a second
offsite/filtered/limit count (classification does not depend on the
budget).
Robots is judged at
visit time: with `respectRobots`, each origin's robots.txt is loaded
through the crawl tab once (guarded; a missing, blocked, unreachable
or non-200 robots.txt means allowed, and `robots.fetched` counts
origins whose load completed with an HTTP response) and parsed for
this crawler: `mcp-browser` groups win over `*` groups, Allow/Disallow
patterns support `*` and a trailing `$` with longest-match precedence
(an Allow wins a tie), and `Crawl-delay` is honoured up to the 10000 ms
cap. Robots patterns are matched with a linear literal-segment matcher
(never a `RegExp` built from the crawled origin's page-controlled
input), the winning rules are selected once per origin, and patterns
over 1024 chars are ignored, as are winning rules past the first 1000
per origin. A disallowed page is counted in
`skipped.robots` and not recorded as visited. Non-HTML responses (by Content-Type) are recorded with
`links: 0` and counted in `skipped.nonHtml`, never parsed. A page that
fails to load (including a guard-blocked one) is recorded with `error`
and the crawl continues.

Return shape (`BrowserSession.crawlSite` in `src/browser.ts`):

```json
{
  "startUrl": "https://example.com/",
  "pages": [
    {
      "url": "https://example.com/",
      "finalUrl": "https://example.com/",
      "depth": 0,
      "status": 200,
      "title": "Example",
      "contentType": "text/html; charset=utf-8",
      "links": 4,
      "metadata": { "...": "PageMetadata, see extract_metadata" }
    }
  ],
  "crawled": 1,
  "skipped": { "robots": 0, "filtered": 0, "duplicate": 0, "offsite": 0, "nonHtml": 0, "limit": 0 },
  "stoppedBy": "done",
  "robots": { "fetched": 1, "rulesApplied": true },
  "durationMs": 1234
}
```

`pages` is in visit (breadth-first) order and `crawled` is its length.
HTTP error statuses (404, 500, …) are recorded with their `status` and
no `error`; `error` is present only when the load itself failed (then
`status` is `null` unless a response had already arrived).
`contentType` is `null` when no response produced one. With
`extract: "text"`/`"markdown"` each HTML page carries `content`
instead of `metadata`; with `"none"`, neither. A page whose metadata
read failed simply omits `metadata`. The result is bounded by
`MAX_RESPONSE_BYTES` by stopping before a page that would not fit
(`stoppedBy: "responseSize"`) — the JSON is always complete. (If the
first page's record alone exceeds a very small cap, it is still
recorded, with its `content`/`metadata` dropped and its long string
fields (the record's and `startUrl`) shortened until it fits.)

Errors: an invalid start URL or one the SSRF guard rejects (before any
tab opens), an invalid include/exclude regex, no free tab
(`Session is at MAX_TABS ...`), and the abort case above. Does not
invalidate your active tab's snapshot refs.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "crawl",
    "arguments": { "url": "https://example.com", "maxPages": 20, "maxDepth": 2, "delayMs": 500 }
  }
}
```

No gating flag.

## get_traffic

Return the currently accumulated request/response log (since the last
`clear_traffic` or `analyze_traffic` call). Optionally filter.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `urlContains` | string (max 2000) | no | — | Substring match against each entry's `url`. |
| `resourceType` | string (max 50) | no | — | Exact match against Playwright's `resourceType` (e.g. `document`, `script`, `xhr`, `fetch`, `image`). |
| `method` | string (1-20, valid HTTP token) | no | — | Case-insensitive match against the request method (e.g. `GET`). |
| `statusMin` | integer, 100-599 | no | — | Only responses with this status or above. `statusMin > statusMax` is an error. |
| `statusMax` | integer, 100-599 | no | — | Only responses with this status or below. |
| `failedOnly` | bool | no | `false` | Only requests that failed or returned status ≥ 400. |
| `sinceId` | integer ≥ 0 | no | — | Only entries with `id` greater than this (e.g. the last id already seen — the counterpart of `wait_for_response`'s `sinceId`). |
| `mimeContains` | string (1-200) | no | — | Case-insensitive substring match against the response MIME type. |
| `limit` | integer, 1-2000 | no | `200` | Max requests returned. |
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to read. |

All filters present must match (the pure `filterTraffic` in
`src/analysis.ts`); entries with no response yet never match a status
bound.

Return shape — same `boundedTraffic` envelope as `analyze_traffic` minus
`finalUrl`/`documentStatus`/`timedOut`, plus `tabTotalRequests`:

```json
{
  "tabTotalRequests": 12,
  "summary": { "...": "TrafficSummary, see analyze_traffic" },
  "totalRequests": 12,
  "shownRequests": 12,
  "truncated": false,
  "requests": [
    {
      "id": 1,
      "method": "GET",
      "url": "https://example.com/",
      "resourceType": "document",
      "requestHeaders": { "...": "..." },
      "status": 200,
      "statusText": "OK",
      "responseHeaders": { "...": "..." },
      "mimeType": "text/html",
      "sizeBytes": 1256,
      "timingMs": 84,
      "startedAt": 1735689600000,
      "finishedAt": 1735689600084
    }
  ]
}
```

`tabTotalRequests` counts everything the tab has logged, while `summary`
and `totalRequests` describe only the filtered set. The `summary` lists at
most 50 failures and 200 domains.

`postData` (truncated to `MAX_POST_BODY_BYTES`, default 4096 bytes),
`postBodyTruncated` (always present: `true` when the captured body was cut
down to that cap and therefore does not hold the whole body — the flag
`export_request` and `replay_request` act on), `urlTruncated` (always
present: `true` when the entry URL was cut to the 4096-byte cap — the flag
`replay_request` acts on), `encodedSizeBytes`/`decodedSizeBytes` (wire and
decoded sizes, each present only when that size was actually measured —
a decoded size read above `MAX_BODY_MEASURE_BYTES` is discarded and
omitted), `isMainFrame` (whether the request was for the page's main
frame; absent only when the frame was unavailable), and `failure`
appear on entries where applicable. Entry URLs are truncated at
4096 bytes. The per-tab log holds at most `MAX_TRAFFIC_ENTRIES` entries
(default 1000, oldest dropped).

Without `ALLOW_COOKIES=true`, `cookie` and `set-cookie` headers (matched
case-insensitively) in `requestHeaders` and `responseHeaders` are never
stored: their values are replaced with
`[REDACTED: set ALLOW_COOKIES=true to capture]` (see `scrubCookieHeaders` in
`src/browser.ts`). With `ALLOW_COOKIES=true` they are captured as-is.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "get_traffic",
    "arguments": { "resourceType": "xhr", "limit": 50 }
  }
}
```

No gating flag.

## get_websocket_messages

Return a tab's WebSocket connections and the messages sent and received on
them since the last `clear_traffic` or `analyze_traffic`. WebSockets do not
appear in `get_traffic`.

**Messages and URLs are not redacted**, even without `ALLOW_COOKIES=true`:
they can contain tokens or private data. They are untrusted page content.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab's WebSocket log to read. |
| `urlContains` | string (max 2000) | no | — | Only connections whose URL contains this substring, and their messages. |
| `since` | integer ≥0 | no | `0` | Only messages with a greater id. Ids keep increasing across resets. |
| `limit` | integer, 1-500 | no | `100` | Max messages returned: the newest, listed oldest first. |

`since` and `limit` affect messages only: every connection matching
`urlContains` is listed.

Return shape:

```json
{
  "totalConnections": 1,
  "shownConnections": 1,
  "totalMessages": 2,
  "shownMessages": 2,
  "truncated": false,
  "connections": [
    {
      "id": 1,
      "url": "wss://example.com/live",
      "state": "open",
      "openedAt": 1760000000000,
      "sentCount": 1,
      "receivedCount": 1
    }
  ],
  "messages": [
    {
      "id": 1,
      "connectionId": 1,
      "direction": "sent",
      "ts": 1760000000100,
      "type": "text",
      "text": "{\"subscribe\":\"prices\"}",
      "sizeBytes": 22
    },
    {
      "id": 2,
      "connectionId": 1,
      "direction": "received",
      "ts": 1760000000200,
      "type": "binary",
      "sizeBytes": 512
    }
  ]
}
```

`state` is `open` or `closed`; a closed connection also has `closedAt`, and a
failed one `error`. Times are epoch milliseconds. `sizeBytes` is the original
payload size; a binary message has no `text`, and a cut text message has
`truncated: true`. `sentCount`/`receivedCount` count everything since the last
reset, including messages no longer kept. The top-level `truncated` is true
when something matching was left out by `limit` or `MAX_RESPONSE_BYTES`
(connections get at most half of it; the newest are kept).

Limits per tab: 100 connections (the oldest closed one is dropped first, with
its messages), 500 messages (oldest dropped), 4096 bytes per text message.

Not listed: sockets blocked by the SSRF guard or a request rule, empty
messages, and ping/pong frames. Sockets opened in web workers may be missing.
Binary messages the page sends may be missing too: those sent as a `Blob`,
which includes messages resent by the SSRF guard's WebSocket route (on by
default) unless the page sets `binaryType` to `"arraybuffer"`.
Navigating to a new page marks its sockets `closed`; after a navigation that
ends on the browser's error page, a socket may still show `open`.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_websocket_messages", "arguments": { "urlContains": "/live", "since": 40 } }
}
```

No gating flag.

## clear_traffic

Reset a tab's traffic log, and its WebSocket log: messages and closed
connections are removed, open connections stay, with their counts at zero.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to reset. |

Return shape: `{ "ok": true }`

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "clear_traffic", "arguments": {} }
}
```

No gating flag.

## add_request_rule

Add a session-wide request rule on the browser context, so it applies to
every tab in the session (popups included), present and future. At most
50 rules per session. Each rule is its own context route, registered
after the SSRF guard's route, so Playwright runs the newest rule first
and a `modify` rule's `fallback()` walks back to the guard.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `urlPattern` | string (1-2000 chars) | yes | — | A glob in Playwright's URL-glob syntax (`**` crosses `/`, `*` does not, `{a,b}` alternates, `\` escapes; at most 4 `*` segments), or a regular expression written `/.../flags` (flags `i m s u`; `g` and `y` are accepted and ignored, since a reused stateful RegExp would match only the first URL it ever saw). An invalid glob/regex, an unsupported flag, or a pattern with a catastrophic-backtracking shape — a nested quantifier (`(a+)+`), a quantified group containing alternation (`(a\|aa)+`), a brace-quantified group (`(a+){2,}`) — is rejected before anything is registered. (This is a heuristic over known shapes, not a proof that an arbitrary accepted regex cannot backtrack; see the threat model.) |
| `resourceTypes` | string[] (1-20 entries, each max 50 chars) | no | all | Only apply to these resource types (lowercase Playwright spellings: `document`, `stylesheet`, `image`, `media`, `font`, `script`, `texttrack`, `xhr`, `fetch`, `eventsource`, `websocket`, `manifest`, `beacon`, `ping`, `cspreport`, `preflight`, `iframe`, `object`, `other`; case-insensitive, `xmlhttprequest` maps to `xhr`; unknown values are rejected). An empty array is an error — omit the field for all types. |
| `action` | enum: `block` \| `mock` \| `modify` | yes | — | `block` aborts matching requests. `mock` fulfills them locally — no network request is made. `modify` sets/removes request headers and hands the request on with `route.fallback()` (never `continue()`), so the SSRF guard still judges its destination: a rule can never route a request somewhere the guard would block, and never disables the guard. |
| `status` | integer, 100-599 | no | `200` | Mock only: response status. |
| `contentType` | string (1-255 chars, no CR/LF) | no | `text/plain; charset=utf-8` | Mock only: response `Content-Type`. A `content-type` entry in `headers` is used as the content type when this field is unset, and dropped from the response headers either way (an explicit `contentType` wins). |
| `body` | string (max 262144 chars) | no | `""` | Mock only: response body. |
| `headers` | record of header name → value (max 50 entries; names max 64 chars and valid HTTP tokens; values max 4096 chars, no CR/LF) | no | — | Mock: response headers. Modify: request headers to set. The `Host` header may never be modified, and the `Cookie` header may not be modified while `ALLOW_COOKIES=false`. `Set-Cookie` is likewise rejected while `ALLOW_COOKIES=false` (on a mock rule it would be sent as a response header and could plant cookies). |
| `removeHeaders` | string[] (max 50, each a valid HTTP token) | no | — | Modify only: request headers to remove (matched case-insensitively; same `Host`/`Cookie` restrictions as `headers`). |

Fields that do not apply to the chosen action (`status`/`contentType`/
`body` on a `modify` or `block` rule, `removeHeaders` on a `mock` rule,
anything but `urlPattern`/`resourceTypes` on a `block` rule) are an
error, not silently ignored. If a header appears in both `headers` and
`removeHeaders` (case-insensitively), the `headers` value wins —
removals apply first, the same remove-then-override order
`replay_request` uses. The request guard always wins over rules: a
request to a destination the guard blocks fails as blocked even when a
`mock` rule matches it, so a blocked URL cannot be mocked. Rules match
the URL a request starts with: redirect hops are not re-matched against
rules (Playwright never routes them), so a `block`/`mock` rule does not
dispose of a hop that is only reached via redirect — an allowed hop
proceeds, and a guard-blocked hop is failed by the guard. For WebSockets only `block` applies (the newest matching
block rule closes the connection); `mock`/`modify` do not. WebSocket
`block` rules are applied by the guard's WebSocket route, so they take
effect only while the SSRF guard is active and `SSRF_GUARD_WEBSOCKETS` is
on (both defaults); with either off, a WebSocket `block` rule never fires.
Neither the guard nor a rule sees a WebSocket opened from inside a Web
Worker (see the threat model's known gaps).

Rules matching the document navigation itself are allowed for `block`
and `mock`. Note what a mocked document means: its scripts run under
that URL's origin, so a mocked page has the same power over the origin
as the real page would (see docs/threat-model.md). Mocked and blocked
requests appear in the traffic log like any other request.

Return shape (`{ "id": "<8 hex chars>", ...rule as stored }` — mock
defaults materialized):

```json
{ "id": "3fa9c1e0", "urlPattern": "**/api/item", "action": "mock", "status": 200, "contentType": "application/json", "body": "{\"id\":7}", "headers": { "x-mock": "yes" } }
```

Errors: the 50-rule cap (`Session already has the maximum of 50 request
rules`), an invalid pattern (see above), a forbidden header (`headers
may not modify the Host header`, `... Cookie header while
ALLOW_COOKIES is off`), a non-token header name, a CR/LF in a header
value, or a field that does not apply to the action. Does not invalidate
snapshot refs (it changes future requests, not any loaded document).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "add_request_rule",
    "arguments": { "urlPattern": "**/*.png", "action": "block", "resourceTypes": ["image"] }
  }
}
```

No gating flag.

## list_request_rules

List the session's request rules in registration order, each with a
`hits` counter: how many requests the rule actually disposed of
(`block`/`mock`/`modify`), not the ones it fell through because the
resource type did not match. Mock bodies are truncated to 200 chars in
the listing. No input fields.

Return shape: a JSON array of `{ "id", ...rule as stored, "hits": n }`
(same stored shape as `add_request_rule`).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "list_request_rules", "arguments": {} }
}
```

No gating flag.

## remove_request_rule

Remove a request rule. With `id`, removes that one rule; without it,
removes every rule in the session.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `id` | string (1-64 chars) | no | remove all | Rule id from `add_request_rule` / `list_request_rules`. An unknown id is an error (`Unknown request rule id: ...`). |

Return shape: `{ "removed": n }` — the number of rules removed.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "remove_request_rule", "arguments": { "id": "3fa9c1e0" } }
}
```

No gating flag.

## export_har

Export a tab's captured traffic as a HAR 1.2 document, so it can be
opened in browser devtools or standard HAR tooling.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to export. |
| `urlContains` | string (max 2000 chars) | no | — | Only export requests whose URL contains this substring. |
| `includeBodies` | bool | no | `false` | Embed text-like response bodies that are still available (see below). |

Return shape: **raw text** — the HAR JSON itself (not JSON-wrapped). The
document is bounded by `MAX_RESPONSE_BYTES` (default 1048576 bytes) by
dropping the oldest entries first; how many were dropped is recorded in
`log.comment` (present only when something was dropped). The JSON is
never byte-truncated, so it always parses. (Under a very small cap the
page title is shortened until even the entry-less skeleton fits. With
`includeBodies`, bodies are read newest-first under a cumulative byte
budget, so entries the cap will drop are never read at all.)

Structure (`buildHar` in `src/analysis.ts`): `log.version` is `"1.2"`,
`log.creator` is `{ "name": "mcp-browser", "version": "<package
version>" }`, `log.pages` holds exactly one page object (the exported tab,
present even when there are no entries), and each
`log.entries[]` carries `startedDateTime` (ISO, from the entry's
`startedAt`), `time` (the measured duration in ms, or elapsed
wall-clock), `request` (`method`, `url`, `httpVersion`, `headers`,
`queryString` parsed from the URL, `postData` when the request had a
body, `headersSize: -1`, `bodySize`), `response` (`status`,
`statusText`, `headers`, `content { size, mimeType, text? }`,
`redirectURL` from the `location` header), and `timings` with `-1` for
every phase (only the total is known). Failed requests appear with
`status: 0`. `response.content.size` is the decoded body size and
`response.bodySize` the encoded (wire) size, each `-1`/0 when unknown.
A request body truncated at capture is omitted from `postData` (with
`bodySize: 0`) rather than exported corrupted, and a capture-truncated
URL — the `url` field itself is then the truncated stored form — yields
an empty `queryString`. Cookie headers are whatever the traffic log holds —
already scrubbed unless `ALLOW_COOKIES=true`.

With `includeBodies: true`, a response body that is still readable
(the browser discards bodies after navigation) and text-like (the same
content-type policy as `get_response_body`) is embedded as
`response.content.text`, capped at 65536 bytes per body. Binary bodies
are never embedded (no base64), and a body that is gone is simply
absent — never an error. Does not invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "export_har", "arguments": { "includeBodies": true, "urlContains": "/api/" } }
}
```

No gating flag.

## discover_api

Reverse-engineer a tab's backend API from the traffic already captured in
it — no navigation, no new requests. Calls are grouped by method, origin
and templated path: path segments that are numeric ids, UUIDs, long
hex/base64-ish tokens, or dates collapse to `{id}`, `{uuid}`, `{token}`
or `{date}` (a `YYYY/MM/DD` triple collapses to one `{date}`), so
`/users/17` and `/users/42` become one endpoint. The token rules are
length-plus-digit/letter-mixture heuristics, so ordinary words survive.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to analyse. |
| `urlContains` | string (max 2000) | no | — | Only consider requests whose URL contains this substring. |
| `includeStatic` | bool | no | `false` | By default only API-like calls count: xhr/fetch/eventsource resource types, plus any request whose response is JSON/XML/GraphQL-like. `true` considers every captured request. WebSocket traffic is not included; see `get_websocket_messages`. |
| `limit` | integer, 1-200 | no | `50` | Max endpoints returned (after sorting by call count). |

Return shape (`discoverApiFromTraffic` in `src/insight.ts`):

```json
{
  "origins": ["https://example.com"],
  "endpoints": [
    {
      "method": "GET",
      "origin": "https://example.com",
      "pathTemplate": "/api/users/{id}",
      "calls": 2,
      "statuses": { "200": 2 },
      "queryParams": [{ "name": "page", "exampleCount": 3, "sample": "1" }],
      "requestContentTypes": [],
      "responseContentTypes": ["application/json"],
      "avgTimingMs": 42,
      "totalBytes": 812,
      "exampleIds": [3, 7]
    },
    {
      "method": "POST",
      "origin": "https://example.com",
      "pathTemplate": "/api/login",
      "calls": 1,
      "statuses": { "200": 1 },
      "queryParams": [],
      "requestContentTypes": ["application/json"],
      "responseContentTypes": ["application/json"],
      "requestBodyShape": {
        "type": "object",
        "fields": { "password": { "type": "string" }, "username": { "type": "string" } }
      },
      "avgTimingMs": null,
      "totalBytes": 57,
      "exampleIds": [9]
    }
  ],
  "totalEndpoints": 2,
  "truncated": false
}
```

`totalEndpoints` counts every group found; `truncated` is true when
`limit` cut the list (endpoints are sorted by call count, then
method/origin/path). `origins` is the sorted set of origins across all
groups. `avgTimingMs` is the mean of the timings actually recorded for
the group, or `null` when none were. `totalBytes` sums the known response
sizes.

Query parameter `sample` values are the first value seen for that name,
truncated to 100 chars — except a parameter whose name looks like a
credential (the same pattern log redaction uses in `src/redact.ts`:
`token`, `secret`, `password`, `api_key`, …), whose sample is replaced by
`"[REDACTED]"`. Credential assignments nested inside an otherwise
ordinary value (e.g. `next=/reset?code=…`) are scrubbed the same way.
At most 50 query parameters are reported per endpoint. Accumulation is
capped earlier: at most 200 distinct query-parameter names per endpoint
are recorded (a name first seen past that cap is never counted, however
often it recurs), and at most 3 example traffic ids (`exampleIds`) are
kept per endpoint.
All strings in the result are truncated to 100 chars.

`requestBodyShape` is a bounded structural sketch of the JSON request
bodies merged across the group's calls: keys and value **types** only
(`"string"`, `"number"`, nested `object`/`array` shapes, `{type:"union"}`
where a field's type varies between calls), depth at most 4 and at most
50 keys in total — never any values. Form-encoded bodies sketch as
`{type:"form", fields:[...names]}`. Bodies that are neither are omitted.

For GraphQL calls, `graphqlOperations` lists the operation names found
(the JSON envelope's `operationName`, the operation named in the `query`
text, a raw GraphQL body, or the `operationName`/`query` URL parameters),
in first-seen order, deduplicated, capped at 100 per endpoint (and 100
per captured request).

Errors: an unknown `tabId`. Does not change anything and does not
invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "discover_api", "arguments": { "limit": 20 } }
}
```

No gating flag.

## export_request

Render one captured request (by traffic `id`) as a ready-to-run snippet
in the chosen format, so a captured call can be pasted into a terminal
or a script. Pure formatting (`formatRequestExport` in
`src/insight.ts`); nothing is sent.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `id` | integer ≥1 | yes | — | Traffic entry id from `get_traffic` / `analyze_traffic`. |
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to look the id up in. |
| `format` | enum: `curl` \| `fetch` \| `httpie` | yes | — | `fetch` is a JavaScript `await fetch(...)` snippet with `//` comments; the other two are shell commands with `#` comments. |

Return shape: **raw text** — the snippet itself (not JSON-wrapped),
bounded by `MAX_RESPONSE_BYTES`. For example:

```
# Cookie header omitted: cookie values are scrubbed from captured traffic unless ALLOW_COOKIES is on
curl -X 'POST' 'https://example.com/api/login' \
  -H 'content-type: application/json' \
  --data-raw '{"username":"ada"}'
```

Quoting is single-quote based for the shell formats: every value is
wrapped in `'…'` with embedded single quotes escaped as `'\''`, so
command substitution, backticks and newlines inside values stay inert.
The `fetch` format uses JSON string literals instead.

HTTP/2 pseudo-headers (`:method`, `:path`, …) and hop-by-hop /
browser-managed headers are dropped: `host`, `content-length`,
`connection`, `keep-alive`, `proxy-*`, `via`, `te`, `trailer(s)`,
`transfer-encoding`, `upgrade`, `accept-encoding` and `set-cookie` never
appear. The body is included only when it was captured **untruncated**
(no `postBodyTruncated` on the entry); a truncated body is omitted and a
leading comment says so, because running the snippet would otherwise
silently send a different body than the page sent. In the `fetch` format
only, a captured body on a GET/HEAD request is omitted with a warning
instead: `fetch()` throws TypeError for such a body before sending
anything (curl/httpie include it as captured).

Cookie headers follow the traffic log's scrubbing exactly: while
`ALLOW_COOKIES=false` the captured `cookie` header is replaced by a
redaction marker at capture time, and this tool drops it and says so in
a comment instead of exporting the marker as a value. With
`ALLOW_COOKIES=true` the real captured cookie header is included like
any other header. Other captured headers (including `authorization`)
are exported as captured — the same exposure as `get_traffic` itself.

Errors: an unknown `id` (`Unknown traffic id: ...`) or `tabId`.
Does not change anything and does not invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "export_request", "arguments": { "id": 9, "format": "curl" } }
}
```

No gating flag.

## replay_request

Re-send a captured request **from inside the page of its tab**, with
optional overrides, and return the response. This is the tool that turns
captured traffic back into a live call — for retrying a request with a
fixed header, or replaying a POST after editing its body.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `id` | integer ≥1 | yes | — | Traffic entry id to replay (defaults for method/URL/headers/body come from this entry). |
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log and page to replay in. |
| `method` | string (1-20, HTTP token) | no | captured method | Override the method. A body (captured or overridden) with `GET`/`HEAD` is an error: `fetch()` forbids it — pass `body: ""` to drop a captured body instead. |
| `url` | string (1-8192) | no | captured URL | Override the URL, absolute or relative to the page. The resolved absolute URL is checked with `assertUrlAllowed` before anything is sent. |
| `headers` | record of header name → value (max 50; names max 64 chars and valid HTTP tokens; values max 4096 chars, no CR/LF) | no | — | Headers to set on the captured request (replacing same-named captured ones, case-insensitively). Same restrictions as request rules: `Host` may never be modified, and `Cookie`/`Set-Cookie` may not while `ALLOW_COOKIES=false`. A `Cookie` override that passes validation (gate on) is still dropped before sending — `fetch()` sends the page's own cookies — so it is never actually sent. |
| `removeHeaders` | string[] (max 50, each a valid HTTP token) | no | — | Captured headers to remove before sending (same restrictions). |
| `body` | string (max 262144 chars) | no | captured body | Override the body. Required when the captured body was truncated (see Errors). `""` on `GET`/`HEAD` means "no body" and drops a captured one. |
| `timeoutMs` | integer, 1-60000 | no | `5000` | Abort budget for the in-page fetch. |

Return shape (`BrowserSession.replayRequest` in `src/browser.ts`):

```json
{
  "status": 200,
  "statusText": "OK",
  "headers": { "content-type": "application/json" },
  "mimeType": "application/json",
  "sizeBytes": 38,
  "body": "{\"id\":7}",
  "durationMs": 41,
  "trafficId": 23
}
```

`headers` are the response headers scrubbed exactly like traffic
(`set-cookie` follows the `ALLOW_COOKIES` gate). `body` is present for
text-like responses (the same content-type policy as
`get_response_body`), truncated to `MAX_RESPONSE_BYTES` with
`bodyNote: "Response body truncated to MAX_RESPONSE_BYTES"` when the
replay response exceeded that cap; for non-text-like responses it is
omitted and `bodyNote` says why. `trafficId` is the new entry the replay
itself created in the tab's traffic log (the replay goes through the log
like any page request); `null` (with a `trafficNote`) if no matching new
entry was found there. `durationMs` is measured in the page. `mimeType` is `null` when the response had no Content-Type.

**How it is sent, and why there is no gate.** The request is issued with
`fetch()` inside the page by a fixed in-page function (caller data
arrives only as arguments), **never** with a Node-side HTTP client or
`context.request` — those would bypass the request guard entirely.
Because it is a real page fetch it passes both guard layers, the
request rules and the traffic log, is subject to CORS, and carries the
page's own cookies under the browser's normal rules — it can do nothing
the page's own script could not do in that origin, which is why it is
not behind the `evaluate` gate (see
[threat-model.md](threat-model.md#replay-and-the-insight-tools)). It is
still **mutating**: it is queued behind the tab's other mutations and
invalidates snapshot refs, because a replayed request can change server
and page state. The tool is annotated destructive (not read-only).

Page-context limits are reported, not hidden: headers the browser sets
or forbids for `fetch()` (`host`, `cookie`, `origin`, `referer`,
`user-agent`, `content-length`, `via`, `sec-*`, `proxy-*`, pseudo-headers,
hop-by-hop headers, `access-control-request-*`, …) are dropped before
sending — for overrides exactly as for captured headers — and the page's
own cookies are sent by the browser instead of a captured `Cookie`
header. (`Host` always, and `Cookie`/`Set-Cookie` while
`ALLOW_COOKIES=false`, are rejected outright rather than dropped — see
Errors.) The
in-page fetch uses pristine `fetch`/`TextDecoder`/`AbortController`
captured before any page script ran, so a page that replaced
`window.fetch` cannot intercept the replay. When the resolved URL's
origin differs from the captured request's origin, captured
`Authorization`/API-key-style headers are stripped unless re-supplied
explicitly via `headers`. Failures surface as errors naming the cause:
a CORS refusal or forbidden-header/method failure explains that the
request ran in the page context and those rules apply, while a
guard-blocked redirect hop or a network failure is named from the
replay's own traffic-log entry (with its traffic id). A relative `url` override resolves
against the page URL.

Errors: an unknown `id`/`tabId`; an invalid method token or unresolvable
URL; a blocked final URL (the usual guard message, e.g. `Host not
permitted by URL_ALLOWLIST: …`, and nothing is sent); a forbidden header
override (`Host`, or `Cookie`/`Set-Cookie` while `ALLOW_COOKIES=false`); a body with
`GET`/`HEAD`; a timeout; a CORS/page-context fetch failure (above); and
— when no `body` override is given and the captured body was truncated
at `MAX_POST_BODY_BYTES` (`postBodyTruncated: true`) — a refusal naming
the cap, rather than replaying a corrupted body. Supply `body` to
replay with known-complete content. Likewise, when no `url` override is
given and the captured URL was truncated at capture
(`urlTruncated: true`), the replay is refused rather than sent to the
corrupted truncated URL; supply the full `url`. Invalidates snapshot refs, even
when the replay fails after starting.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "replay_request",
    "arguments": { "id": 9, "body": "{\"username\":\"ada\"}" }
  }
}
```

No gating flag (see above).

## audit_page

A security and privacy review of the active tab's page, built from the
document's captured response headers, the tab's traffic since the last
clear, cookie attribute metadata recorded at capture time, and the
DOM's forms and subresources. Pure judging (`auditPage` in
`src/insight.ts`); the browser only collects and enriches. Collection is
capped in-page (at most 200 forms and 500 subresources are read), so on a
page with more, forms/subresources past the cap are not audited; cookie
judging is likewise bounded (at most 2000 distinct cookies retained and
500 cookie findings materialized — cookies/findings past those bounds
still deduct from the score arithmetically, they are just not listed).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab to audit. |

Return shape:

```json
{
  "url": "https://example.com/",
  "score": 85,
  "findings": [
    {
      "id": "csp-missing",
      "severity": "medium",
      "title": "Content-Security-Policy header is missing",
      "detail": "The document response carried no Content-Security-Policy header.",
      "evidence": {}
    }
  ],
  "headers": {
    "present": { "strict-transport-security": "max-age=63072000; includeSubDomains" },
    "missing": ["content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy", "permissions-policy"]
  },
  "thirdParties": [{ "domain": "cdn.other.net", "requests": 3, "types": ["script"], "bytes": 1200 }],
  "cookies": [
    {
      "name": "sid",
      "flags": { "secure": false, "httpOnly": false, "sameSite": null },
      "issues": ["cookie-missing-secure", "cookie-missing-httponly", "cookie-missing-samesite"]
    }
  ],
  "mixedContent": [{ "url": "http://example.com/x.js", "kind": "script", "source": "traffic" }],
  "forms": [{ "action": "http://example.com/login", "method": "POST", "insecure": true, "hasPasswordField": true }]
}
```

Findings state only what was observed — never a speculation about what a
server might do (for CORS, only the `Access-Control-Allow-Origin: *`
with `Access-Control-Allow-Credentials: true` combination is claimed;
origin reflection cannot be known from captured responses). When no
document response was captured for the current page, the document-header
checks below are skipped (`headers.present`/`missing` are empty) rather
than reported missing. Checks, by finding id:

- `insecure-document` (high) — the document itself was served over HTTP.
- `csp-missing` (medium); `csp-unsafe-inline` / `csp-unsafe-eval`
  (medium, judged on the effective policy following the real fallback
  chains — `script-src-elem`/`script-src-attr`, else `script-src`, else
  `default-src` for inline script; `script-src` else `default-src` for
  eval; keywords compared case-insensitively); `csp-unsafe-inline-style`
  (low, via `style-src-elem`/`style-src-attr` → `style-src` →
  `default-src`);
  `csp-wildcard-source` (low, one per directive carrying a bare `*`).
- `hsts-missing` (medium, HTTPS pages only — browsers ignore STS over
  HTTP); `hsts-short-max-age` (low, under one year);
  `hsts-max-age-invalid` (low).
- `x-content-type-options-missing` / `-invalid` (low).
- `frame-protection-missing` (medium: neither `X-Frame-Options` nor a
  CSP `frame-ancestors`); `x-frame-options-invalid` (low — on pages
  WITHOUT a CSP `frame-ancestors` directive, an `X-Frame-Options` value
  other than `DENY`/`SAMEORIGIN`, including `ALLOW-FROM`, which modern
  browsers ignore).
- `referrer-policy-missing`, `permissions-policy-missing` (low).
- `cors-wildcard-with-credentials` (high), per distinct URL.
- Cookie attributes, per cookie: `cookie-missing-secure` (medium),
  `cookie-samesite-none-without-secure` (medium, instead of the plain
  missing-Secure issue), `cookie-missing-httponly` (low),
  `cookie-missing-samesite` (low). The same ids appear in each cookie's
  `issues` list in `cookies`.
- `mixed-content` (high) — HTTP subresources on an HTTPS page, from the
  traffic log and the DOM, deduplicated by URL+kind across both sources
  (traffic preferred when both saw it); the list itself is in
  `mixedContent`.
- `password-form-insecure-action` (high, password form posting to HTTP),
  `password-field-on-insecure-page` (high), `form-insecure-action`
  (low, an HTTPS page's form downgrading to HTTP).
- `third-party-scripts` (info) — cross-party script origins, from the
  DOM and script traffic.
- `missing-subresource-integrity` (low) — cross-origin scripts/styles
  (origin differs from the page's) without an `integrity` attribute.
- `server-version-disclosure` / `x-powered-by-version-disclosure` (low
  when the value carries a version number) and the `-header-disclosure`
  info variants otherwise, on the document response.

Findings are sorted by severity (high → info), then id/title/detail, and
capped at 100. The score starts at 100 and deducts 15 per high, 8 per
medium and 3 per low finding (info deducts nothing), floored at 0,
computed over every finding before the cap. `headers.present` carries
the six monitored headers that were present (values truncated to 500
chars); `headers.missing` lists the rest. `thirdParties`, `cookies`,
`mixedContent` and `forms` are capped at 50/100/50/50 entries in the
return lists — cookie and form findings (and their score deductions) are
computed over every cookie/form before those caps, so an entity past the
cap is unlisted but never unaudited.

**Third party** is defined without a public-suffix list (none is
available and no dependency may be added for one): a different host that
does not share the last two labels — `cdn.example.com` is first-party to
`example.com`, `other.co.uk` counts as the same party as `example.co.uk`
(a known consequence of the heuristic), and IP literals compare as
whole hosts. Subresource integrity instead uses the ordinary
cross-origin test (scheme/host/port differ, subdomains included).

Cookies are reported by name and attributes only — **never values**.
The metadata is recorded at capture time in the response listener
(`parseSetCookieHeader` in `src/insight.ts`), before the `set-cookie`
header is scrubbed for the traffic log; the value is discarded unread
beyond finding the name. When the same cookie is set repeatedly, the
last write wins.

Errors: an unknown `tabId`, or the DOM read failing (a wedged or
error page). Does not change anything and does not invalidate the
snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "audit_page", "arguments": {} }
}
```

No gating flag.

## performance_metrics

Core Web Vitals and load timing for a tab's current document, collected
in-page with buffered `PerformanceObserver`s (`buffered: true`) for
paint, largest-contentful-paint, layout-shift, longtask, resource and
navigation entries, with the performance timeline as a fallback for
anything an observer did not deliver. The in-page wait is bounded
(500ms of observer delivery, then collection), and the tool call itself
times out at 10000ms, so it resolves in bounded time even if observers
never fire.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab to measure. |

Return shape (`shapePerformanceMetrics` in `src/insight.ts`):

```json
{
  "url": "https://example.com/",
  "navigation": {
    "ttfbMs": 412,
    "domContentLoadedMs": 1050,
    "loadMs": 1800,
    "transferSize": 12345,
    "type": "navigate"
  },
  "paint": { "fcpMs": 900, "lcpMs": 2100, "lcpElement": "div#hero.hero-text" },
  "cls": 0.04,
  "longTasks": { "count": 2, "totalMs": 180 },
  "resources": {
    "count": 24,
    "byType": { "script": 9, "img": 5, "link": 4 },
    "slowest": [{ "url": "https://example.com/app.js", "durationMs": 640, "transferSize": 50000, "initiatorType": "script" }],
    "largest": [{ "url": "https://example.com/hero.png", "durationMs": 300, "transferSize": 800000, "initiatorType": "img" }]
  },
  "memory": { "usedJSHeapSize": 12000000, "totalJSHeapSize": 20000000, "jsHeapSizeLimit": 4000000000 },
  "ratings": { "lcp": "good", "cls": "good", "ttfb": "good", "fcp": "good" }
}
```

Fields the browser did not report are `null`, never fabricated: a
navigation field is null when its timing is 0 or absent, `longTasks`
counts are null when long-task reporting was unavailable, `cls` is null
when layout-shift entries are unsupported (otherwise it is the largest
session-window sum — a new window after a >1s gap or a >5s span —
excluding shifts with recent input, as Core Web Vitals defines it), a resource's `transferSize`
is null when unreported, and each rating is null when its metric is.
`paint.lcpElement` (tag, `#id`, up to three `.classes`, truncated to 100
chars) is omitted when no element was reported. `memory` is present
only when the browser exposes `performance.memory`. `resources.count`
is the timeline's total; `byType` counts the collected entries by
initiator type; `slowest` and `largest` are the top 10 by duration and
by transfer size (unreported values sort last). The entries collected
from the page are capped at 1000, so on a page with more resources the
top-10 lists and `byType` cover that prefix while `count` stays exact
(as exact as the browser's resource-timing buffer is).

Ratings use the published Core Web Vitals thresholds (boundaries
inclusive on the better side): LCP good ≤ 2500ms, poor > 4000ms; CLS
good ≤ 0.1, poor > 0.25; TTFB good ≤ 800ms, poor > 1800ms; FCP good ≤
1800ms, poor > 3000ms (`rateMetric` / `METRIC_THRESHOLDS` in
`src/insight.ts`).

Errors: an unknown `tabId`; a wedged page that never answers the
collection within 10000ms. Does not change anything and does not
invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "performance_metrics", "arguments": {} }
}
```

No gating flag.

## get_response_body

Read the body of one captured request — the response `get_traffic` /
`analyze_traffic` only describe — by its traffic entry `id`. The
Playwright `Response` behind each entry is retained (keyed by the entry,
never serialized) and its body read on demand.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `id` | integer ≥1 | yes | — | Traffic entry id from `get_traffic` / `analyze_traffic`. |
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to look the id up in. |

Return shape (`BrowserSession.getResponseBody` in `src/browser.ts`), one
of:

```json
{ "id": 3, "url": "https://example.com/api/item", "status": 200, "mimeType": "application/json", "sizeBytes": 38, "encoding": "utf8", "body": "{\"id\":7}" }
```

```json
{ "id": 4, "url": "https://example.com/blob", "status": 200, "mimeType": "application/octet-stream", "sizeBytes": 8, "encoding": "base64", "body": "AAECA/r/DA==" }
```

Text-like content types (the same policy as response-size measurement:
`text/*`, JSON/XML/JavaScript types, `+json`/`+xml` suffixes) return
`encoding: "utf8"` with `body` truncated to `MAX_RESPONSE_BYTES` (with a
truncation marker). Anything else returns `encoding: "base64"` and fails
if the body exceeds `MAX_DOWNLOAD_BYTES`. `sizeBytes` is the body's actual
byte length (before truncation/encoding); `mimeType` is the response's
`content-type`, or `null` when it had none.

Errors are distinct per cause: an unknown `id` (`Unknown traffic id: ...`);
a request that failed (`... failed (net::...) and has no response body`);
a request with no response yet (still in flight); a redirect response
(any 3xx status — it has no body); an event-stream response
(`text/event-stream` has no complete body to return, and fails
immediately rather than after a timeout); a binary body over `MAX_DOWNLOAD_BYTES`;
and `Response body for traffic id ... is no longer available (the browser
discards response bodies after navigation)` when the retained response
can no longer produce its body.

Bodies are **not redacted**: they are returned exactly as the page sent
them, including when `ALLOW_COOKIES=false` (the body is page content the
caller could read from the page itself; only `cookie`/`set-cookie`
*headers* are scrubbed). Treat them as untrusted content. Does not
invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_response_body", "arguments": { "id": 3 } }
}
```

No gating flag.

## wait_for_response

Wait until a request matching the filters has a response in a tab, and
return that traffic entry. The tab's log is scanned first, then the call
subscribes to response completions (the tab's traffic waiter set) rather
than polling — so a response that already arrived after the last action
is found immediately, subject to `sinceId`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `urlContains` | string (1-2000 chars) | yes | — | Substring the request URL must contain. |
| `method` | string (1-20 chars, valid HTTP token) | no | — | Case-insensitive method match (e.g. `GET`). |
| `status` | integer, 100-599 | no | — | Exact response status to wait for (e.g. `200`). |
| `sinceId` | integer ≥ 0 | no | `0` | Only responses with traffic `id` greater than this are considered; `0` considers the whole log. Pass the id of the last response you handled to wait for the next one. |
| `timeoutMs` | integer, 1-60000 | no | `5000` | |
| `tabId` | string (1-64) | no | active tab | Which tab's traffic log to wait on. |

Return shape: one traffic entry, exactly as in `get_traffic`'s
`requests` (including `id` — pass it to `get_response_body`):

```json
{ "id": 7, "method": "GET", "url": "https://example.com/api/item", "resourceType": "fetch", "requestHeaders": { "...": "..." }, "status": 200, "statusText": "OK", "mimeType": "application/json", "startedAt": 1735689600000, "finishedAt": 1735689600104 }
```

On timeout the error names the filter waited on, e.g.
`wait_for_response timed out after 5000ms waiting for a matching response (urlContains="/api/item", sinceId=7)`.
A failed request has no response and never satisfies the wait. Does not
invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "wait_for_response", "arguments": { "urlContains": "/api/item", "timeoutMs": 10000 } }
}
```

No gating flag.

## click

Click the first element matching a selector, waiting for it to be
visible and enabled.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `selector` | string (1-2000 chars) | yes | — | CSS selector, or any Playwright selector (`text=...`, `xpath=...`). |
| `timeoutMs` | integer, 1-60000 | no | `5000` | Applies to the click (`0` is rejected). |

Return shape: `{ "ok": true, "url": "<page URL afterwards>" }`. Invalidates
the snapshot, even if the click fails.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "click",
    "arguments": { "selector": "#submit", "timeoutMs": 10000 }
  }
}
```

No gating flag.

## wait_for_selector

Wait until an element matching a selector is visible. An element that is
in the DOM but hidden does not satisfy the wait.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `selector` | string (1-2000 chars) | yes | — | CSS selector, or any Playwright selector (`text=...`, `xpath=...`). |
| `timeoutMs` | integer, 1-60000 | no | `5000` | |

Return shape: `{ "ok": true }`

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "wait_for_selector",
    "arguments": { "selector": ".results-loaded" }
  }
}
```

No gating flag.

## query_elements

Structured extraction from the active tab without snapshot refs and
without the `evaluate` gate: every element matching a selector, with its
tag, text, visibility, any requested attributes, and its resolved
absolute `href`/`src` where it has them.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `selector` | string (1-2000 chars) | yes | — | Same selector syntax as `click` (CSS, or any Playwright selector). |
| `attributes` | string[] (max 10 entries, each max 64 chars matching `/^[a-zA-Z_:][-a-zA-Z0-9_:.]*$/`) | no | — | Attribute names to read back (e.g. `data-kind`); an invalid name is rejected by the schema. |
| `limit` | integer, 1-500 | no | `50` | Max elements returned; `total` still counts every match. |

Return shape (`BrowserSession.queryElements` in `src/browser.ts`):

```json
{
  "total": 4,
  "shown": 2,
  "truncated": true,
  "elements": [
    { "index": 0, "tag": "a", "text": "Alpha", "visible": true, "attributes": { "data-kind": "alpha" }, "href": "https://example.com/target" }
  ]
}
```

Per element: `index` is the position in the full match list; `tag` is the
lower-cased tag name; `text` is the element's `innerText` with whitespace
normalized to single spaces, capped at 500 characters (once a page-wide
200000-node visit budget is exhausted, later elements fall back to
a bounded rendered-text walk that likewise skips `display: none` /
`visibility: hidden` text); `visible` is false
for `display: none` / `visibility: hidden` / no layout boxes;
`attributes` holds only the requested attributes the element actually has
(values capped at 1024 characters); `href` / `src` appear only when the
element has that (non-empty) property, resolved to the absolute URL the
property returns (capped at 4096 characters). `truncated` is true when
`total > shown`.

A selector matching nothing returns `total: 0` with an empty `elements`
array — not an error. An invalid selector throws Playwright's error
(cleaned like other tool errors). Reads the active tab only (no `tabId`),
needs no refs, and does not invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "query_elements",
    "arguments": { "selector": "li a", "attributes": ["data-kind"], "limit": 10 }
  }
}
```

No gating flag.

## get_html

Return the current page's HTML (capped, with a truncation marker). No input
fields.

Return shape: **raw text**, not JSON — the HTML itself
(`BrowserSession.getHtml` in `src/browser.ts`), truncated to
`MAX_RESPONSE_BYTES` (default 1048576 bytes) with a trailing marker if it
doesn't fit:

```
<html>...
[...TRUNCATED: showing 1048512 of 2400012 bytes...]
```

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_html", "arguments": {} }
}
```

No gating flag.

## screenshot

Capture a screenshot of the current page, or a single element when `ref` is
given. All fields are optional — a zero-arg call returns a full-viewport PNG.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | no | — | Snapshot ref — screenshot just that element instead of the page. Cannot be combined with `fullPage` or `clip`. |
| `fullPage` | bool | no | `false` | Capture the full scrollable page instead of just the viewport. Cannot be combined with `clip` or `ref`. |
| `clip` | `{x,y,width,height}` | no | — | Pixel region of the viewport to capture; `x` and `y` are 0-1000000 and `width`/`height` are positive, up to 16384. |
| `format` | enum: `png` \| `jpeg` | no | `png` | |
| `quality` | int 0-100 | no | — | Requires `format: "jpeg"`. |

`ref` cannot be combined with `fullPage` or `clip`, `fullPage` and `clip`
cannot be combined, and `quality` requires `format: "jpeg"` — each is an
error, not silently ignored. (`ref` otherwise follows the same snapshot
lifecycle as `click_ref`/`fill`/etc. — see below.)

Return shape: MCP **image** content block
(`BrowserSession.screenshot` in `src/browser.ts`):

```json
{ "content": [{ "type": "image", "data": "<base64>", "mimeType": "image/png" }] }
```

`mimeType` is `image/jpeg` when `format: "jpeg"` is given. The call fails
(throws) if the resulting image exceeds `MAX_DOWNLOAD_BYTES` (default
10485760 bytes).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "screenshot", "arguments": { "fullPage": true } }
}
```

No gating flag.

## evaluate

Only registered when `ALLOW_EVALUATE=true`.

Run a JavaScript expression in the page and return the result. Note that
`evaluate` alone — regardless of `ALLOW_COOKIES` — can read JS-accessible
secrets such as non-HttpOnly cookies (`document.cookie`) and web storage;
the two gates are not independent protections (see
[threat-model.md](threat-model.md#the-lethal-trifecta)).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `script` | string (1-100000 chars) | yes | — | A JavaScript *expression*, passed to Playwright's `page.evaluate`. |

Return shape: `{ "result": <whatever the expression evaluates to> }` (an
`undefined` result is reported as `null`, so the key is never dropped).
The serialized result is size-capped at `MAX_RESPONSE_BYTES` (default 1048576
bytes); anything larger is truncated with a truncation marker.

Times out after `EVAL_TIMEOUT_MS` (default 5000ms); on timeout the tab is
reset to a blank page (it keeps its `tabId`, and the context's cookies
survive) before the error is thrown (`BrowserSession.evaluate` in
`src/browser.ts`). Evaluating also invalidates the snapshot, also on
failure.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "evaluate",
    "arguments": { "script": "document.title" }
  }
}
```

**Gating flag: `ALLOW_EVALUATE=true`.** Default off. See
[threat-model.md](threat-model.md#the-lethal-trifecta) — combined with
`get_html`/`analyze_traffic` (attacker-controlled content into the model's
context) and `navigate` (exfiltration channel), this is a lethal trifecta.

## set_cookies

Only registered when `ALLOW_COOKIES=true`.

Inject cookies into the browser context (e.g., for session login).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `cookies` | array of cookie objects, 1-500 entries | yes | — | See below. |
| `cookies[].name` | string (min 1 char) | yes | — | |
| `cookies[].value` | string | yes | — | |
| `cookies[].domain` | string (min 1 char) | yes | — | |
| `cookies[].path` | string | no | `/` | |
| `cookies[].expires` | number | no | — | Unix time in seconds; omit for a session cookie. |
| `cookies[].httpOnly` | bool | no | — | |
| `cookies[].secure` | bool | no | — | |
| `cookies[].sameSite` | enum: `Strict` \| `Lax` \| `None` | no | — | |

Return shape: `{ "ok": true, "count": <number of cookies set> }`
(`BrowserSession.setCookies` in `src/browser.ts`).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "set_cookies",
    "arguments": {
      "cookies": [
        { "name": "session", "value": "abc123", "domain": "example.com", "path": "/", "httpOnly": true, "secure": true, "sameSite": "Lax" }
      ]
    }
  }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off.

## get_cookies

Only registered when `ALLOW_COOKIES=true`.

Retrieve all cookies from the current context. No input fields.

Return shape: Playwright's `Cookie[]` (`context.cookies()`,
`BrowserSession.getCookies` in `src/browser.ts`) — each entry has `name`,
`value`, `domain`, `path`, `expires`, `httpOnly`, `secure`, `sameSite`.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_cookies", "arguments": {} }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off.

---

# Accessibility snapshot + ref-driven interaction

The tools below replace brittle CSS selectors with a model-friendly
**snapshot → ref → mutation → re-snapshot** cycle:

1. Call `snapshot` — get a compact text tree with a stable `ref` (`e1`,
   `e2`, …) on every addressable node.
2. Use the ref in a ref-driven tool (`click_ref`, `type`, `fill`,
   `fill_form`, `hover_ref`, `select_option`, `drag`, `wait_for_ref`).
3. Any mutation (or a navigation — `navigate`, `back`, `forward`, `reload`,
   `analyze_traffic`, `click` — even when it fails) **invalidates** the ref
   map. Calling a ref-driven tool with a stale snapshot, or with a ref that
   was not in the latest snapshot, is rejected: `Snapshot is stale — call
   `snapshot` again before using refs` or `Unknown ref: ... — not in the latest snapshot, call
   snapshot again`. A ref action that fails after its ref resolved also
   invalidates the snapshot, since it may have half-happened —
   re-snapshot before using any ref again. (An unknown/stale ref is
   rejected before the action starts and leaves the snapshot as it was.)
4. Reads that do **not** mutate the page (`snapshot`, `wait_for_text`,
   `wait_for_load_state`, `extract_text`, `extract_markdown`,
   `console_log`, `get_dialogs`, `query_elements`, `get_response_body`,
   `extract_metadata`, `extract_table`, `wait_for_response`,
   `screenshot`, `get_html`) do not invalidate the map.
   (`wait_for_ref` likewise only waits and does not invalidate, and
   `hover_ref` and `scroll` do not invalidate either — refs you already
   have keep working after a hover or a scroll, though content a scroll
   lazy-loads needs a new snapshot to get refs of its own.)

Refs resolve to the exact element they were issued for, including elements
inside iframes: a ref for an element in an iframe looks like `f1e2` (frame
`f1`, element `e2`) and resolves to that element in that frame.

Selector-based tools (`click`, `wait_for_selector`) remain available
unchanged — refs are additive.

## snapshot

Capture an accessibility-tree snapshot of the current page as indented
YAML-like text, exactly as Playwright's `ariaSnapshot({ mode: "ai" })`
produces it. Each line is `- <role> "<name>"` followed by a `[ref=...]`
marker; pass the token inside the marker to the ref tools. Content inside
iframes is included, with refs that carry a frame prefix (such as `f1e2`).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `diff` | bool | no | `false` | Return only what changed since this tab's previous snapshot (see below), instead of the whole tree. A full snapshot costs the most tokens of any read; after an action, a diff is usually a handful of lines. |

Returns raw text (not JSON-wrapped), truncated to `MAX_RESPONSE_BYTES`
(default 1048576 bytes).

Only tokens of the form `e<number>` or `f<number>e<number>` are accepted as
refs. If the page keeps changing while the snapshot is taken, the snapshot
is retried, and then fails with `The page kept changing while it was being
snapshotted — try again`.

**Diff mode.** With `diff: true`, the tab's previous snapshot text (kept
bounded by `MAX_RESPONSE_BYTES`, along with the URL it was taken at — it
survives ref invalidation, because a diff is taken right after a mutation)
is compared with the new one by an LCS over lines with `[ref=…]` tokens
masked: ref numbers are assigned in snapshot order, so inserting one
element renumbers every later ref, and matching on raw lines would report
the whole tail as changed. The output is a header line stating the
added/removed counts and that all refs in the new snapshot are valid,
followed by:

- `+ ` added lines, carrying the **new** refs;
- `- ` removed lines, with the stale ref masked to `[ref=removed]` so it
  cannot be mistaken for a usable one;
- unchanged **ancestor** lines (the indent-ancestors of a change, in the
  new snapshot's numbering) as `  `-prefixed context, so each change can
  be located in the tree. Every other unchanged line is omitted.

All refs from the new snapshot — including refs on lines not shown — are
valid afterwards, exactly as after a full snapshot, and a ref printed in
a diff works with the next ref call. Every successful snapshot (diff or
full) becomes the baseline for the next diff. Falls back to the full
snapshot when there is no previous snapshot for the tab, the page URL
changed since it, either snapshot was truncated at `MAX_RESPONSE_BYTES`
(a diff over truncated texts could falsely report no changes), the LCS
would exceed its size guard (4M line pairs), or the diff would not be
smaller than the full text. Snapshot semantics
otherwise are unchanged: refs are always the newest snapshot's, and any
mutation still invalidates them.

Example response:

```
- generic [active] [ref=e1]:
  - heading "Welcome" [level=1] [ref=e2]
  - textbox "Search" [ref=e3]
  - button "Submit" [ref=e4]
  - iframe [ref=e5]:
    - button "Accept" [ref=f1e2]
  - link "Docs" [ref=e6] [cursor=pointer]:
    - /url: /docs
```

## click_ref

Click the element identified by a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | yes | — | A ref returned by the most recent `snapshot`. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget for the click. |

Return shape: `{ ok: true, url: "<page URL afterwards>" }`. Invalidates the
snapshot on success, and also if the click fails after the ref resolved
(an unknown ref is rejected before anything starts and preserves it).

## type

Type text via the keyboard, one key event at a time (fires real
`keydown`/`input`/`keyup` listeners, unlike `fill`). With `ref`, types
into that element; without it, types at whatever currently has focus.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | no | — | Snapshot ref. Omit to type at current focus. |
| `text` | string (max 10000 chars) | yes | — | The text to type. |
| `clear` | bool | no | `false` | Clear the target's existing content first. |
| `pressEnter` | bool | no | `false` | Press Enter after typing. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. Only applies when `ref` is given. |

Without `clear`, text is inserted at the caret, which focusing the field
places at the start.

Return shape: `{ ok: true, url: "<page URL afterwards>" }`. Invalidates the
snapshot (also on failure).

## fill

Set a form field's value directly (faster than `type`, but skips per-key
events).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | yes | — | Snapshot ref. |
| `value` | string (max 100000 chars) | yes | — | The value to set. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Invalidates the snapshot (also on failure).

## fill_form

Fill many form fields from one snapshot in a single call, instead of one
mutation (and re-snapshot) per field. Each field is set according to the
element it actually is, determined in-page: a checkbox/radio takes a
boolean (`setChecked`), a `<select>` takes a string or string array
(`selectOption`; an empty array clears a multiple select), and a text
input, textarea or contenteditable element takes a
string (`fill`). Other elements (range/color/hidden/button-type inputs,
`contenteditable="false"`, plain elements) are rejected as not fillable
form fields. All refs — every field's, and `submitRef`'s — are
validated against the current snapshot before anything is touched, so a
bad ref fails the call without half-filling. On a per-field failure the
call stops and throws an error naming the field index/ref and how many
fields were already filled (those stay filled; a `submitRef` is then not
clicked). With `submitRef`, that element is clicked after all fields are
set.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `fields` | array of `{ ref, value }`, 1-50 entries | yes | — | `ref` is a snapshot ref (1-64 chars). `value` is a string (max 100000 chars), a boolean, or a string[] (0-100 entries, each max 2000 chars; an empty array clears a multiple select) — the shape the element requires (see above); a mismatch is a per-field error naming the field. |
| `submitRef` | string (1-64 chars) | no | — | Snapshot ref to click after all fields are set. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget, per field/action. |

Return shape (`BrowserSession.fillForm` in `src/browser.ts`):

```json
{ "ok": true, "filled": 4, "submitted": true, "url": "https://example.com/form" }
```

`submitted` is false when no `submitRef` was given. Invalidates the
snapshot (also on failure, once the call has started acting on fields).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "fill_form",
    "arguments": {
      "fields": [
        { "ref": "e3", "value": "Ada" },
        { "ref": "e5", "value": true },
        { "ref": "e7", "value": "g" }
      ],
      "submitRef": "e9"
    }
  }
}
```

No gating flag.

## hover_ref

Hover the mouse over the element identified by a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | yes | — | Snapshot ref. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Does **not** invalidate the snapshot — refs
you already have keep working after a hover, though elements a hover
reveals need a new snapshot to get refs of their own.

## scroll

Scroll the active tab. Exactly one mode must be given: a `ref` to scroll
into view, a `to` destination, or a pixel delta. Scrolling is the way to
trigger lazy-loaded content (infinite scroll, reveal-on-scroll), after
which a new `snapshot` shows what loaded.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | no | — | Snapshot ref to scroll into view. One mode only. |
| `to` | enum: `top` \| `bottom` | no | — | Scroll to the very top or bottom of the page. One mode only. |
| `deltaX` | number, -100000-100000 | no | — | Pixels to scroll horizontally. `deltaX` and `deltaY` together are the one delta mode. |
| `deltaY` | number, -100000-100000 | no | — | Pixels to scroll vertically. |

Giving no mode, or more than one mode, is an error (`scroll requires
exactly one of ...` / `scroll takes exactly one of ...`).

Return shape (`BrowserSession.scroll` in `src/browser.ts`):

```json
{ "ok": true, "scrollX": 0, "scrollY": 4312, "scrollHeight": 5032, "viewportHeight": 720, "atBottom": true }
```

`atBottom` is true when the viewport has reached the end of the
scrollable page (within a pixel), so a caller can loop — scroll,
snapshot/process, scroll — until it is. Positions are CSS pixels of the
page's scrolling element.

Mutating, but does **not** invalidate the snapshot — scrolling changes no
document structure, so refs keep resolving to the same elements (the
`hover_ref` precedent). Content a scroll lazy-loads still needs a new
snapshot to get refs. Active tab only (no `tabId`).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "scroll", "arguments": { "to": "bottom" } }
}
```

No gating flag.

## emulate

Set emulation overrides on the active tab — viewport size, color scheme,
motion preference, media type, user agent, locale, timezone, geolocation
— and return the full emulation state now in force on that tab. Fields
not given keep their current values; `reset: true` clears every override
on the tab first, and fields given alongside it are then applied on top
of the cleared state. Applies to this one tab only: popups and new tabs start
un-emulated, and the stored state is re-applied if the tab's page is
recreated (the `evaluate`-timeout reset). Invalidates snapshot refs
(layout changes).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `viewport` | `{ width, height }`, each integer 200-4000 | no | — | Viewport size in CSS pixels (Playwright `setViewportSize`). A reset restores the default 1280x720. |
| `colorScheme` | enum: `light` \| `dark` \| `no-preference` | no | — | `prefers-color-scheme`. |
| `reducedMotion` | enum: `reduce` \| `no-preference` | no | — | `prefers-reduced-motion`. |
| `media` | enum: `screen` \| `print` | no | — | CSS media type. Re-applied after navigations, because the browser drops the emulated media type on navigation. |
| `userAgent` | string (max 500 chars) | no | — | `navigator.userAgent` override (CDP). |
| `locale` | string, BCP-47-looking (`en-US`, `fr-FR`) | no | — | Shape-checked by regex; what the browser resolves it to is its own business. |
| `timezoneId` | string, IANA-looking (`Europe/London`, `UTC`) | no | — | Shape-checked by regex, then validated against the ICU timezone database. An unknown zone is rejected (`Invalid timezoneId: ...`) and nothing in that call is applied. |
| `geolocation` | `{ latitude, longitude, accuracy? }` | no | — | Latitude -90-90, longitude -180-180, accuracy in meters ≥0. Also grants the `geolocation` permission scoped to this tab's current http(s) origin (context-wide only when the tab has no http(s) origin); a reset (or closing/resetting the last granting tab) revokes it via `clearPermissions` when no tab retains a geolocation override. |
| `geolocation.latitude` | number, -90-90 | yes (with `geolocation`) | — | |
| `geolocation.longitude` | number, -180-180 | yes (with `geolocation`) | — | |
| `geolocation.accuracy` | number, 0-1000000 | no | — | |
| `reset` | bool | no | `false` | Clear every override on this tab first; fields given alongside it are then applied. Counts as the required field on its own; `reset: false` alone does not. |

At least one field (or `reset: true`) is required — an empty call is an
error. Return shape is the emulation state itself
(`BrowserSession.emulate` in `src/browser.ts`) — the stored overrides, so
an empty object after a reset:

```json
{ "viewport": { "width": 400, "height": 300 }, "colorScheme": "dark", "timezoneId": "America/New_York" }
```

```json
{}
```

Viewport and the media features go through Playwright; user agent,
locale, timezone and geolocation go over a CDP session kept on the tab
(the overrides live and die with that session). Scripts already run on
the loaded page do not re-run — reload to observe new values in page
content. Active tab only (no `tabId`).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "emulate",
    "arguments": { "viewport": { "width": 390, "height": 844 }, "colorScheme": "dark" }
  }
}
```

No gating flag.

## set_network_conditions

Set per-tab network and CPU throttling on the active tab over CDP, and
return the conditions now in force. At least one field (or a `preset`)
is required — an empty call is an error. Fields not given keep their
current values. Stored on the tab and re-applied if the tab's page is
recreated. Applies to this one tab only. Does **not** invalidate
snapshot refs (throttling changes no document structure).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `offline` | bool | no | `false` | Simulate a dropped connection: fetches and navigations fail. |
| `latencyMs` | integer, 0-60000 | no | `0` | Added latency per request, milliseconds; `0` removes it. |
| `downloadKbps` | integer, 1-1000000 | no | unlimited | Download throughput cap in kbps. |
| `uploadKbps` | integer, 1-1000000 | no | unlimited | Upload throughput cap in kbps. |
| `cpuSlowdown` | number, 1-20 | no | `null` (unthrottled; `null` is rate 1 over CDP) | CPU throttling multiplier. Set `1` for no throttling; the returned state reports `null` when unset/cleared. |
| `preset` | enum: `slow-3g` \| `fast-3g` \| `4g` \| `offline` \| `none` | no | — | Named network conditions (table below). Mutually exclusive with the individual network fields (`offline`/`latencyMs`/`downloadKbps`/`uploadKbps`) — combining them is an error; `cpuSlowdown` may accompany a preset. `"none"` clears every network condition and any previously-set CPU throttling (an explicit `cpuSlowdown` given with it applies on top). |

Preset table (throughput in kbps):

| Preset | latencyMs | downloadKbps | uploadKbps | offline |
|:--|:--|:--|:--|:--|
| `slow-3g` | 400 | 400 | 160 | no |
| `fast-3g` | 150 | 1500 | 750 | no |
| `4g` | 20 | 4000 | 3000 | no |
| `offline` | 0 | unlimited | unlimited | yes |
| `none` | 0 | unlimited | unlimited | no (and CPU slowdown cleared) |

Return shape is the conditions in force (`BrowserSession.setNetworkConditions`
in `src/browser.ts`); throughput is `null` when unlimited:

```json
{ "offline": false, "latencyMs": 800, "downloadKbps": null, "uploadKbps": null, "cpuSlowdown": null }
```

Applied over the same CDP session that carries the tab's emulation
overrides, with throughput converted to bytes/sec (`-1` = unlimited, per
the CDP protocol) and the CPU rate sent as `Emulation.setCPUThrottlingRate`.
Scripts already running are unaffected until they next use the network/CPU.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "set_network_conditions", "arguments": { "preset": "offline" } }
}
```

No gating flag.

## select_option

Select one or more options in a `<select>` identified by a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | yes | — | Snapshot ref (of the `<select>`). |
| `values` | string[] (1-100 entries, each max 2000 chars) | yes | — | One or more option values (or labels) to select. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true, selected: string[] }`. Invalidates the snapshot
(also on failure).

## press_key

Press a keyboard key or chord at whatever element currently has focus.
Examples: `Enter`, `Escape`, `Control+A`, `Meta+K`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `key` | string (1-100 chars) | yes | — | Playwright key syntax (see [keyboard docs](https://playwright.dev/docs/api/class-keyboard#keyboard-press)). |

Return shape: `{ ok: true, url: "<page URL afterwards>" }`. Invalidates the
snapshot (also on failure).

## drag

Drag the element at `fromRef` onto the element at `toRef`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `fromRef` | string (1-64 chars) | yes | — | Source ref. |
| `toRef` | string (1-64 chars) | yes | — | Target ref. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Invalidates the snapshot (also on failure).

## wait_for_ref

Wait for the element identified by a snapshot ref to reach a given state.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | yes | — | Snapshot ref. |
| `state` | enum | no | `visible` | `attached` / `visible` / `hidden` / `detached`. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Does **not** invalidate the snapshot. The ref
must still be from the latest snapshot — a stale snapshot or an unknown ref
is rejected as described above.

## wait_for_text

Wait for the given text to appear (and be visible) anywhere on the page.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `text` | string (1-2000 chars) | yes | — | Literal text to wait for. |
| `timeoutMs` | int 1-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Does not invalidate the snapshot.

## wait_for_load_state

Wait for the page to reach a given load state.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `state` | enum | no | `load` | `load` / `domcontentloaded` / `networkidle`. |
| `timeoutMs` | int 1-60000 | no | `NAV_TIMEOUT_MS` | Wait budget. Defaults to the `NAV_TIMEOUT_MS` config value (default 30000) instead of 5000. |

Return shape: `{ ok: true }`. Does not invalidate the snapshot.

## back

Navigate back in browser history. No input.

Return shape: `{ ok: true, url: string, status: number | null, navigated: boolean }`.
`navigated` is `false` when there was no earlier entry to move to. After a
history step (`back`/`forward`/`reload`) the landed URL is re-checked by
the SSRF guard — history can restore a document without any network
request for the request guard to see. Invalidates the snapshot, even when
the step fails.

## forward

Navigate forward in browser history. No input.

Return shape: same as `back` (`navigated` is `false` when there was no
later entry). Invalidates the snapshot, even when the step fails.

## reload

Reload the current page. No input.

Return shape: same as `back`. Invalidates the snapshot, even when the
reload fails.

## extract_text

Return whitespace-normalized visible text — the whole page body, or a
single element when `ref` is given. The result is truncated to
`MAX_RESPONSE_BYTES` (default 1048576 bytes).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | no | (whole page) | Snapshot ref. |

Return shape: raw text (not JSON-wrapped). Does not invalidate the
snapshot.

## extract_markdown

Convert the page body (or a single element when `ref` is given) to Markdown
via `turndown`. Preserves headings, links, lists, tables. Content inside
`script`, `style`, `noscript`, `template` and `iframe` elements is dropped
rather than emitted as text. The result is truncated to
`MAX_RESPONSE_BYTES` (default 1048576 bytes).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | no | (whole page) | Snapshot ref. |

Return shape: raw text (not JSON-wrapped). Does not invalidate the
snapshot.

## extract_metadata

One call returning what the active page says about itself. Collected
in-page with a fixed function; shaping, bounding and JSON-LD parsing
happen in Node (`shapeMetadata` in `src/analysis.ts`). Every string
field is capped at 500 chars; URLs (canonical, feeds, icons) are
resolved absolute. No input fields.

Return shape (`BrowserSession.extractMetadata` in `src/browser.ts`):

```json
{
  "url": "https://example.com/",
  "title": "Example",
  "description": "…",
  "canonical": "https://example.com/",
  "lang": "en",
  "charset": "UTF-8",
  "robots": "index,follow",
  "openGraph": { "title": "OG Title", "type": "website" },
  "twitter": { "card": "summary", "title": "Twitter Title" },
  "jsonLd": [{ "@context": "https://schema.org", "@type": "WebSite" }],
  "jsonLdErrors": 1,
  "feeds": [{ "href": "https://example.com/feed.xml", "type": "application/rss+xml", "title": "RSS feed" }],
  "icons": ["https://example.com/favicon.ico"],
  "headings": [{ "level": 1, "text": "Main heading" }]
}
```

Scalar fields the page doesn't declare are `null` — except `title` and
`url`, which are always strings (`title` is `""` when the page has no
`<title>`). `openGraph`/`twitter`
keys are the suffixes after `og:`/`twitter:` (at most 50 entries each).
`jsonLd` holds at most 20 parsed blocks within a bounded total size;
invalid blocks are counted in `jsonLdErrors`, not thrown. `feeds` and
`icons` hold at most 20 entries; `headings` the first 50 `h1`-`h6`, in
document order, with whitespace-normalized text. Does not invalidate the
snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "extract_metadata", "arguments": {} }
}
```

No gating flag.

## extract_table

Extract one table as structured data, instead of the mush `extract_text`
makes of it. The target is the element at `ref` (a table, or any element
containing one) or, by default, the `index`-th `<table>` on the page.
The header row comes from the last `<thead>` row or a leading row
containing `<th>` cells (otherwise there is none); `colspan` cells are
repeated across the columns they span and `rowspan` cells are carried
into the rows they span; rows are padded to a uniform width. Only a
row's own cells are read (a table nested inside a cell is separate, and
its text is excluded from the outer cell). Cell text is
whitespace-normalized and capped at 500 chars.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | no | — | Snapshot ref of a table, or of an element containing one. |
| `index` | integer, 0-1000 | no | `0` | Which matching table to extract (0-based), among those within `ref` when one is given, else on the page. |
| `maxRows` | integer, 1-1000 | no | `200` | Max body rows returned (the header row is not counted). |
| `format` | enum: `json` \| `csv` \| `markdown` | no | `json` | `csv` is RFC 4180 (comma/quote/newline fields quoted, quotes doubled, CRLF lines, header row first when present, every row padded to the widest row, and cells starting with `=`/`+`/`-`/`@` quote-prefixed so they cannot become spreadsheet formulas); `markdown` escapes pipes and builds the separator row under the header (an empty header row when the table has none). |

Return shape for `format: "json"` (`BrowserSession.extractTable` in
`src/browser.ts`):

```json
{
  "tables": 2,
  "index": 0,
  "headers": ["Name", "City"],
  "rows": [["Alice", "New York, NY"]],
  "totalRows": 3,
  "truncated": false
}
```

`tables` counts every table found in the target; `totalRows` counts body
rows on the page (header excluded) and `truncated` is true when
`maxRows` cut the rows or the column budget did (at most 100 columns are
kept; the in-page expansion also caps total placed cells/chars before
anything crosses back). For `csv`/`markdown` the return is **raw text**:
the same headers/rows rendered in that format (still truncated to
`MAX_RESPONSE_BYTES`). Fails with `extract_table: no table found at
index N (M table(s) found …)` when there is no table at `index`. Does
not invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "extract_table", "arguments": { "index": 0, "format": "csv" } }
}
```

No gating flag.

## run_steps

Run a known sequence of existing tools, in order, in this session, in
one call — e.g. navigate, wait, click, extract — instead of one model
round-trip per tool. Each step is dispatched through the same registered
handler (`registerTool`'s wrapper in `src/tools.ts`) and strict zod
validation (`z.object(inputSchema).strict()`), and counts in the
per-tool metrics exactly as a direct call would; a validation failure
is reported as that step's error, without the handler running. Steps
are stricter than direct calls here: unknown top-level argument keys
are rejected in a step, while a direct call silently ignores them (the
SDK strips unknown keys before the handler runs), so a typo'd key fails
a step instead of falling back to defaults.
`run_steps` cannot call itself. A step naming an unregistered tool —
including a gated tool whose gate is off, which is not registered at
all — fails that step with `Unknown tool: <name>`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `steps` | array of `{ tool, arguments? }`, 1-20 entries | yes | — | `tool` is a registered tool name (1-64 chars). `arguments` is that tool's argument object (default `{}`), validated strictly: unknown context keys are rejected per step. |
| `stopOnError` | bool | no | `true` | Stop the batch at the first failing step; `false` runs every step. |

Return shape:

```json
{
  "completed": 3,
  "failed": 1,
  "results": [
    { "index": 0, "tool": "navigate", "ok": true, "result": { "ok": true, "url": "https://example.com/", "status": 200 }, "durationMs": 84 },
    { "index": 1, "tool": "click", "ok": false, "error": "locator.click: Timeout 300ms exceeded.", "durationMs": 301 }
  ]
}
```

Each result carries `index`, `tool`, `ok` and `durationMs`, plus
`result` (on success) or `error` (on failure). A step result that is
JSON text is embedded as parsed JSON, not an escaped string; a raw-text
result (snapshot, extract_text, …) stays a string. **Results are text
only**: a step whose tool returns an image (`screenshot`) yields a
placeholder note (`[image content from "screenshot" omitted …]`) rather
than the base64 — call the tool directly to receive the image — and a
`download_file`/`pdf` step whose result carries `contentBase64` likewise
yields a placeholder string (`[download_file content omitted …]` /
`[pdf content omitted …]`); an error-shaped `download_file` result
(`{error, filename, sizeBytes}`) passes through as an object. The
whole response is bounded by `MAX_RESPONSE_BYTES` by truncating the
largest step results first (with a marker / a `{truncated, preview}`
object), which keeps the JSON valid (the pure `boundRunSteps` in
`src/analysis.ts`). Not read-only (steps may mutate). If a middle step
fails with `stopOnError: true`, later steps do not run and `results`
ends at the failed step.

Note that refs do not survive across steps any differently than across
calls: a mutating step still invalidates the snapshot, so a sequence
that snapshots, acts by ref, and acts by ref again needs the refs from
steps before the mutation — i.e. plan for one snapshot per batch segment
(`fill_form` covers the common multi-field case).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "run_steps",
    "arguments": {
      "steps": [
        { "tool": "navigate", "arguments": { "url": "https://example.com" } },
        { "tool": "wait_for_selector", "arguments": { "selector": "#app" } },
        { "tool": "extract_text", "arguments": {} }
      ]
    }
  }
}
```

No gating flag (gated tools used as steps still require their flag, and
are `Unknown tool` steps without it).

## console_log

Return buffered browser `console.*` messages and uncaught page errors,
optionally only those after a given event id.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `since` | int ≥0 | no | (all) | Return only entries with `id > since`. |
| `tabId` | string (1-64) | no | active tab | Which tab's console buffer to read, without switching to it. |

The console buffer is per-tab, bounded by `MAX_CONSOLE_EVENTS`
(default 500, oldest dropped). Each event's text is truncated to 8192 bytes
on capture. Return shape: `ConsoleEvent[]` where each entry is
`{ id, type, text, ts }`. `type` is one of `console`'s subtypes (`log`,
`warning`, `error`, `debug`, `info`, …) or `pageerror` for uncaught
exceptions. If the result would exceed `MAX_RESPONSE_BYTES` (default
1048576 bytes), the oldest events are dropped (the newest events are kept).

Does not invalidate the snapshot.

## set_dialog_handler

Choose how this session answers JavaScript dialogs (`alert`, `confirm`,
`prompt`) on every tab — including popups and recreated pages — and
return the policy now in force. Every dialog is answered automatically
(the page is blocked inside the dialog call until it is) and recorded for
`get_dialogs`; the policy is session-wide, not per tab. The default is
`dismiss`, matching the previous auto-dismiss behaviour. A `beforeunload`
dialog is always accepted, so navigation is never blocked, whatever the
policy.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `action` | enum: `accept` \| `dismiss` | yes | — | How to answer dialogs. |
| `promptText` | string (max 2000 chars) | no | — | Text entered when an accepted `prompt()` fires. Only kept for `accept`. With no `promptText`, an accepted prompt enters the dialog's own default value. |
| `once` | bool | no | `false` | Apply to the next dialog only, then revert to the previous policy. A `beforeunload` dialog does not consume a one-shot policy. |

Return shape (`BrowserSession.setDialogHandler` in `src/browser.ts`): the
policy now in force. For a `once` call that is the one-shot policy (which
will answer the next dialog, then revert); otherwise the new standing
policy. `promptText` is absent when none is in force for that policy
(including whenever `action` is `dismiss`):

```json
{ "action": "accept", "promptText": "ada-lovelace", "once": true }
```

```json
{ "action": "dismiss", "once": false }
```

Setting a standing policy also drops any pending one-shot. Does not
invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "set_dialog_handler",
    "arguments": { "action": "accept", "promptText": "ada-lovelace", "once": true }
  }
}
```

No gating flag.

## get_dialogs

Return the JavaScript dialogs a tab has shown, optionally only those
after a given event id — the dialog counterpart of `console_log`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `since` | int ≥0 | no | (all) | Return only entries with `id > since`. |
| `tabId` | string (1-64) | no | active tab | Which tab's dialog log to read, without switching to it. |

The dialog log is per-tab and bounded (the newest 500 dialogs are kept,
oldest dropped). Each entry's `message`, `defaultValue` and `promptText`
are truncated to 8192 bytes on capture. Return shape: `DialogRecord[]`:

```json
[
  { "id": 1, "type": "confirm", "message": "Proceed?", "action": "dismiss", "ts": 1735689600000 },
  { "id": 2, "type": "prompt", "message": "Your name?", "defaultValue": "default-name", "action": "accept", "promptText": "ada-lovelace", "ts": 1735689600100 }
]
```

`type` is `alert`, `confirm`, `prompt` or `beforeunload`; `action` is
what was done with it (`accept` / `dismiss` — `beforeunload` is always
`accept`). `defaultValue` appears only for a prompt that offered one.
`promptText` appears only for an accepted prompt, holding the text
actually entered — the policy's supplied text, or the dialog's default
when the policy supplied none — truncated to 8192 bytes in the log (the
full text is what `prompt()` receives; only a default longer than that
is cut here, since policy-supplied text is itself schema-capped). If the result would exceed
`MAX_RESPONSE_BYTES` (default 1048576 bytes), the oldest entries are
dropped (the newest are kept).

Does not invalidate the snapshot.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_dialogs", "arguments": { "since": 2 } }
}
```

No gating flag.

---

# Multi-tab, storage state, downloads/uploads, PDF

The tools below round out the Playwright surface: multiple tabs per
session, saving/restoring cookies across sessions, downloading and
uploading files, and PDF export. All additive — every tool above keeps
working unchanged, and (unless it takes its own `tabId`) continues to
operate on whatever tab is currently *active*. Tools that take an
optional `tabId` default to the active tab: `get_traffic`,
`get_websocket_messages`,
`get_response_body`, `clear_traffic`, `console_log`, `get_dialogs`,
`download_file`, `wait_for_response`, `export_har`, `discover_api`,
`export_request`, `replay_request`, `audit_page`,
`performance_metrics`, and `get_storage` — so their data can be read
from a specific tab without switching to it.

A session holds at most `MAX_TABS` tabs (default 20). `new_tab` fails once
that limit is reached, and popups the page opens itself past the limit are
closed instead of adopted. A tab whose page closes itself (e.g.
`window.close()`) disappears from `list_tabs`.

## new_tab

Open a new browser tab, optionally navigating it to a URL. The new tab
becomes active — subsequent tool calls (click, snapshot, navigate, ...)
target it until `switch_tab` changes that. A page the browser opens itself
(`target="_blank"`, `window.open()`) is also adopted as a tab, but does
**not** become active — use `list_tabs`/`switch_tab` to find and focus it.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | no | — | If given, navigated immediately after the tab opens (same validation as `navigate`). The URL is checked before a tab is spent on it. |

Fails with `Session is at MAX_TABS (...) — close a tab first` once the
session already has `MAX_TABS` tabs (default 20).

Return shape (`BrowserSession.newTab` in `src/browser.ts`):

```json
{ "ok": true, "tabId": "a1b2c3d4", "url": "https://example.com/" }
```

`tabId` is a random 8-hex-character id, stable for the tab's lifetime.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "new_tab", "arguments": { "url": "https://example.com" } }
}
```

No gating flag.

## list_tabs

List all open tabs in this session, including popups the page opened itself.
A tab whose page closed itself is no longer listed. No input fields.

Return shape (`BrowserSession.listTabs` in `src/browser.ts`):

```json
[
  { "tabId": "a1b2c3d4", "url": "https://example.com/", "title": "Example Domain", "active": true },
  { "tabId": "e5f6a7b8", "url": "about:blank", "title": "", "active": false }
]
```

Each tab's `url` is truncated at 4096 bytes and its `title` at 1024 bytes.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "list_tabs", "arguments": {} }
}
```

No gating flag.

## switch_tab

Make the given tab the active tab — every tool that doesn't take its own
`tabId` (click, snapshot, navigate, screenshot, ...) targets whichever tab
is active.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | yes | — | From `new_tab` or `list_tabs`. |

Return shape: `{ "ok": true, "tabId": "<tabId>" }` (`BrowserSession.switchTab`
in `src/browser.ts`). Throws `Unknown tabId: ...` if it doesn't exist.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "switch_tab", "arguments": { "tabId": "a1b2c3d4" } }
}
```

No gating flag.

## close_tab

Close the given tab.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | yes | — | From `new_tab` or `list_tabs`. |

Return shape: `{ "ok": true, "activeTabId": "<tabId>" }`
(`BrowserSession.closeTab` in `src/browser.ts`), where `activeTabId` names
the tab that is active afterwards.
**Refuses to close the last remaining tab** — throws `Cannot close the last
remaining tab` instead, so this tool can never zero the session. (A page
that closes ITSELF — `window.close()`, a crash — can still leave a session
with zero tabs; `list_tabs` then shows empty and `new_tab` opens a fresh
one.) If the closed tab was active, the active tab moves to whichever tab
is now first in iteration order.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "close_tab", "arguments": { "tabId": "e5f6a7b8" } }
}
```

No gating flag.

## download_file

Return the most recently downloaded file in a tab (default: the active tab)
as base64. A download is captured automatically whenever the page triggers
one (e.g. clicking a download link) — there's no separate "start download"
tool.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string (1-64) | no | active tab | Which tab's downloads to read. |

Return shape (`BrowserSession.downloadFile` in `src/browser.ts`), one of:

```json
{ "filename": "report.pdf", "sizeBytes": 45213, "contentBase64": "..." }
```

```json
{ "error": "Download exceeds MAX_DOWNLOAD_BYTES (10485760 bytes)", "filename": "report.pdf", "sizeBytes": 52428800 }
```

The second shape is also returned, with `sizeBytes: 0` and an `error`
saying so, when the most recent download failed or was cancelled (including
one cancelled because `MAX_DOWNLOADS` saves were already in progress) — the
tool reports the newest attempt, never the file before it.

The second shape is returned (not thrown) when the file exceeds
`MAX_DOWNLOAD_BYTES` (default 10485760 bytes): oversized files are discarded
right after saving, so they are not kept on disk either. Throws `No
downloads recorded for this tab` if the tab has never triggered a download.
At most `MAX_DOWNLOADS` files (default 20) are kept per session; when a new
download would exceed that, the oldest downloaded files are deleted first
(session-wide, across tabs). Failed, cancelled and oversized attempts
never evict a kept file — only files actually on disk count toward the
cap. Downloaded files are removed when the session closes. The returned
`filename` is the page-suggested name reduced to one safe path segment
and truncated to 200 bytes.

If a download in the tab is still being saved, the call waits for it (up to
`NAV_TIMEOUT_MS` plus a short settle grace) rather than returning the
previous file. A session can
have at most `MAX_DOWNLOADS` saves in progress at once; further downloads
are cancelled.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "download_file", "arguments": {} }
}
```

No gating flag.

## upload

Upload one or more in-memory files into a `<input type=file>` identified by
a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string (1-64 chars) | yes | — | Snapshot ref of the file input. |
| `files` | array, 1-20 entries | yes | — | See below. |
| `files[].name` | string (1-255 chars) | yes | — | Filename presented to the page. |
| `files[].contentBase64` | string | yes | — | File content as standard base64 with padding (no whitespace, not the URL-safe alphabet). Anything else is rejected. |
| `files[].mimeType` | string (max 255 chars) | no | `application/octet-stream` | |

Return shape (`BrowserSession.upload` in `src/browser.ts`):

```json
{ "ok": true, "count": 1, "totalBytes": 4096 }
```

Throws if the combined (decoded) size of `files` exceeds
`MAX_UPLOAD_TOTAL_BYTES` (default 10485760 bytes). `ref` must come from the
most recent `snapshot` call, same lifecycle rule as `click_ref`/`fill`/etc.
Invalidates the snapshot once the upload is attempted against the ref,
whether or not that attempt succeeds; an oversized upload is rejected
before the ref is used.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "upload",
    "arguments": {
      "ref": "e7",
      "files": [{ "name": "notes.txt", "contentBase64": "aGVsbG8gd29ybGQ=", "mimeType": "text/plain" }]
    }
  }
}
```

No gating flag.

## pdf

Render the current page to a PDF.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `format` | enum | no | `Letter` | `A4` \| `Letter` \| `Legal` \| `Tabloid` \| `Ledger` \| `A0` \| `A1` \| `A2` \| `A3` \| `A5` \| `A6`. |
| `landscape` | bool | no | `false` | |

Return shape (`BrowserSession.pdf` in `src/browser.ts`):

```json
{ "format": "Letter", "sizeBytes": 82134, "contentBase64": "JVBERi0xLjQ..." }
```

Fails (throws) if the resulting PDF exceeds `MAX_DOWNLOAD_BYTES` (default
10485760 bytes). Chromium-only (Playwright's `page.pdf()` throws on other
engines — not a
concern here since both backends are Chromium). The CloakBrowser stealth
backend may still refuse depending on how it patches Chromium's print
pipeline; there's no CI coverage against it, so treat PDF support there as
best-effort.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "pdf", "arguments": { "format": "A4", "landscape": true } }
}
```

No gating flag.

## save_state

Only registered when `ALLOW_COOKIES=true`.

Export the browser context's storage state (cookies + per-origin
localStorage) as a JSON string. No input fields. Pass the result to
`load_state` to restore both.

Return shape: **raw text** (not JSON-wrapped) — the JSON string itself
(`BrowserSession.saveState` in `src/browser.ts`). The tool response's
`content[0].text` *is* `JSON.stringify(await context.storageState())`, so
parse it once client-side to get `{ cookies: [...], origins: [...] }`.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "save_state", "arguments": {} }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off — same lethal-trifecta
risk as `set_cookies`/`get_cookies`.

## load_state

Only registered when `ALLOW_COOKIES=true`.

Restore a JSON storageState string produced by `save_state` (in this
session or another one — that's the point): **cookies and per-origin
localStorage**, via `BrowserContext.setStorageState` on the live context.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `state` | string | yes | — | A JSON string as returned by `save_state`. Fully validated (see below) before anything is applied. |

Return shape (`BrowserSession.loadState` in `src/browser.ts`):

```json
{ "ok": true, "cookies": 3, "origins": 1, "localStorageEntries": 5 }
```

The counts are the numbers of cookies, origins and localStorage entries
in the (validated) input that was applied.

**This replaces state; it does not merge.** Playwright's
`setStorageState` clears the context's existing cookies (and cache, and
tracked origins' storage) before applying the given state, so anything
in the current session that is not in the string is gone afterwards.
Open tabs are not navigated or closed; Playwright seeds each origin
from a temporary page whose requests are fulfilled locally with an
empty document, so no request reaches the network for it and the SSRF
guard is not bypassed — and that temporary page is parked out of tab
adoption while the restore runs, so it never appears as (or is closed
as) a tab.

Validation (`validateStorageState` in `src/analysis.ts`) runs before
the clear, so a malformed state fails with the session untouched:
invalid JSON (`state is not valid JSON — pass the string returned by
save_state`); a value that is not an object, or whose `cookies` /
`origins` is present but not an array (`state is not a storage-state
object — pass the string returned by save_state`); a cookie without a
non-empty string `name`/`domain` and string `value` (bad `expires` /
`httpOnly` / `secure` / `sameSite` likewise); an origin that is not an
http(s) URL; a `localStorage` entry without string `name`/`value`.
Counts are bounded (1000 cookies, 100 origins, 1000 entries per
origin). Cookie `expires` must be `-1` or a Unix timestamp in
`0..253402300799` (the range Playwright accepts — checked here so the
failure lands before anything is cleared). Two origins that normalize
to the same origin are merged, later same-name entries winning. A
missing `cookies`/`origins` defaults to empty — which,
given the replace semantics, means restoring an empty state.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "load_state", "arguments": { "state": "{\"cookies\":[],\"origins\":[]}" } }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off.

## get_storage

Only registered when `ALLOW_COOKIES=true` — Web storage holds the same
kind of session secrets as cookies (auth tokens routinely live in
localStorage), so it shares the cookie gate.

Read localStorage or sessionStorage for a tab's current origin. A
fixed in-page function reads the store; shaping and bounding happen in
Node.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `kind` | enum: `local` \| `session` | yes | — | Which store to read. |
| `key` | string (1-256 chars) | no | all keys | Return only this entry. |
| `tabId` | string (1-64) | no | active tab | Which tab's origin to read. |

Return shape (`BrowserSession.getStorage` in `src/browser.ts`):

```json
{ "origin": "https://example.com", "kind": "local", "entries": { "token": "abc123" }, "total": 2, "truncated": false }
```

`total` is the number of keys in the store (or, with `key`, 1 if that
key exists else 0). Without `key`, at most 200 entries are returned,
values are capped at 4096 chars, and the whole result is bounded to
`MAX_RESPONSE_BYTES` by dropping trailing entries (`truncated: true`
when anything was dropped — by the key cap, the byte bound, or a store
larger than what was read back). On an opaque origin (`about:blank`,
`data:`) where storage is unavailable, the call fails with
`Storage is unavailable on an opaque origin ...`. Read-only: does not
invalidate snapshot refs.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_storage", "arguments": { "kind": "local", "key": "token" } }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off.

## set_storage

Only registered when `ALLOW_COOKIES=true`, for the same reason as
`get_storage`: storage is session-secret material.

Write to the **active tab's** current-origin localStorage or
sessionStorage. Calls run in order — clear, then sets, then removes —
when several are combined in one call. The store is snapshotted first
and restored on any failure (such as quota), so a failed call leaves it
unchanged.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `kind` | enum: `local` \| `session` | yes | — | Which store to write. |
| `entries` | record of string → string (max 50 keys; keys max 256 chars, values max 65536 chars) | no | — | Keys to set. More than 50 keys is an error. |
| `remove` | string[] (max 50, each max 256 chars) | no | — | Keys to remove. |
| `clear` | bool | no | `false` | Clear the whole store first. |

Return shape (`BrowserSession.setStorage` in `src/browser.ts`):

```json
{ "ok": true, "origin": "https://example.com", "total": 2 }
```

`total` is the store's key count after the call. On an opaque origin
(`about:blank`, `data:`) the call fails with `Storage is unavailable on
an opaque origin ...`. Invalidates snapshot refs, like other mutations.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "set_storage",
    "arguments": { "kind": "session", "entries": { "tab": "1" }, "remove": ["stale"] }
  }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off.

## save_profile

Only registered when `ALLOW_COOKIES=true` **and** `PROFILE_DIR` is set.
Saves the browser context's storage state (cookies + per-origin
localStorage — exactly what `save_state` exports) as a named
server-side profile: one JSON file per profile under `PROFILE_DIR`.
Unlike `save_state`, the state itself **never passes through the
model** — the call takes a name and returns counts.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `name` | string matching `^[a-z0-9][a-z0-9_-]{0,63}$` | yes | — | Profile name. Anything else (uppercase, slash, `..`, leading `-`/`_`, over 64 chars) is rejected by the schema. |

Return shape:

```json
{ "ok": true, "name": "main", "savedAt": "2026-01-02T03:04:05.000Z", "sizeBytes": 812, "cookies": 3, "origins": 1 }
```

The write is atomic (a unique temp file in the same directory, then a
rename — readers never see a half-written profile) at mode `0600` in a
directory kept at `0700`; saving over an existing name replaces it and
does not consume a second slot. Errors: the store cap
(`...maximum of ... profiles (MAX_PROFILES)`), a state over
`MAX_PROFILE_BYTES`, or a symlink at the profile path (refused, never
written through). Profiles are **credentials at rest**: plaintext on
disk, shared by every client holding the API key (see
docs/threat-model.md) — mount a dedicated volume for `PROFILE_DIR`
(see the README).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "save_profile", "arguments": { "name": "main" } }
}
```

**Gating flags: `ALLOW_COOKIES=true` and `PROFILE_DIR` set.** Both off by
default.

## load_profile

Only registered when `ALLOW_COOKIES=true` **and** `PROFILE_DIR` is set.
Restores a saved profile through the same validated path as
`load_state`: cookies AND per-origin localStorage, **replacing** the
context's current cookies/storage (not merging), with the whole state
validated before anything is cleared. The profile contents never pass
through the model.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `name` | string matching `^[a-z0-9][a-z0-9_-]{0,63}$` | yes | — | Profile name from `save_profile` / `list_profiles`. |

Return shape (same counts as `load_state`, plus the name):

```json
{ "ok": true, "name": "main", "cookies": 3, "origins": 1, "localStorageEntries": 5 }
```

Errors: an unknown name (`Unknown profile ... — see list_profiles`), a
file over `MAX_PROFILE_BYTES`, a state that no longer validates, or a
symlink at the profile path (refused, never read through).

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "load_profile", "arguments": { "name": "main" } }
}
```

**Gating flags: `ALLOW_COOKIES=true` and `PROFILE_DIR` set.** Both off by
default.

## list_profiles

Only registered when `ALLOW_COOKIES=true` **and** `PROFILE_DIR` is set.
Lists the profiles in `PROFILE_DIR` — name, saved-at time, size, and
cookie/origin counts. Never returns contents. A profile file that no
longer parses still lists (with zero counts) so it can be deleted by
name; a symlink at a profile path is skipped, never followed. No input
fields. Read-only.

Return shape: a JSON array of
`{ "name": "...", "savedAt": "<ISO time>", "sizeBytes": 812, "cookies": 3, "origins": 1 }`,
sorted by name.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "list_profiles", "arguments": {} }
}
```

**Gating flags: `ALLOW_COOKIES=true` and `PROFILE_DIR` set.** Both off by
default.

## delete_profile

Only registered when `ALLOW_COOKIES=true` **and** `PROFILE_DIR` is set.
Deletes a named profile file. An unknown name is an error; a symlink at
the profile path is refused and left in place for the operator.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `name` | string matching `^[a-z0-9][a-z0-9_-]{0,63}$` | yes | — | Profile name from `list_profiles`. |

Return shape: `{ "ok": true, "name": "main", "deleted": true }`.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "delete_profile", "arguments": { "name": "main" } }
}
```

**Gating flags: `ALLOW_COOKIES=true` and `PROFILE_DIR` set.** Both off by
default.

## get_session_log

Return this session's activity log: the tool calls made in the session
that reached a registered handler once a session existed (including each
`run_steps` step individually, plus the `run_steps` call itself; steps
rejected before dispatch — unknown tool, invalid arguments, nesting —
are recorded too when a session already exists), recorded by the tool
wrapper with its outcome. Calls rejected by schema validation before any
handler runs, and calls made before a session exists, may be absent.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `since` | integer ≥ 0 | no | — | Only entries with `id` greater than this (e.g. the last id already seen). |
| `tool` | string (1-64 chars) | no | — | Only entries for this tool name. |
| `failedOnly` | bool | no | `false` | Only failed calls. |
| `limit` | integer, 1-500 | no | `100` | Max entries returned (the most recent matches). |

Return shape:

```json
{
  "entries": [
    { "id": 12, "ts": 1735689600123, "tool": "navigate", "ok": true, "durationMs": 84, "args": { "url": "https://example.com/", "waitUntil": "load" } },
    { "id": 13, "ts": 1735689600300, "tool": "click", "ok": false, "durationMs": 300, "error": "locator.click: Timeout 300ms exceeded.", "args": { "selector": "#go", "timeoutMs": 300 } }
  ]
}
```

Entries are newest last, `id`s monotonic. `args` is a redacted SUMMARY,
never the caller's raw arguments: URLs pass through `redactUrl` (credential
query values blanked; `urlContains`-style match fragments and crawl
patterns get the same credential scrub), long strings truncate to 100 chars, and
secret-bearing VALUES are never recorded — cookie values (`set_cookies`
records a count and cookie names), `set_storage` entry values (keys
only), `type`/`fill`/`fill_form` values (lengths/counts/refs only), an
`evaluate` script (its length), request/mock bodies (lengths; header
names only — an `add_request_rule`'s pattern/action/status/contentType
are recorded, the pattern scrubbed like a URL fragment), a `load_state`
string (its length), profile contents (only the profile name), selected
option values (count only), uploaded file contents (names/types only),
a `press_key` key and waited-for text (lengths only). The summarizer is default-deny per tool
(`src/session-log.ts`): a field not on a tool's allowlist is dropped.
`error` is the cleaned tool error, truncated to 300 chars. The log is
in-memory, bounded by `MAX_SESSION_LOG_ENTRIES` (default 500, oldest
dropped), and dropped when the session closes — it is a session's view
of itself, not an audit trail. This call itself is recorded after it
returns, so it appears in later reads, not its own result. Read-only.

Example:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "get_session_log", "arguments": { "failedOnly": true, "limit": 20 } }
}
```

No gating flag.

## MCP resources

Separate from tools, the server registers read-only MCP resources over
the same session state, with the same `MAX_RESPONSE_BYTES` bounding and
traffic-log cookie scrubbing as the corresponding tools:

- `browser://tabs` — the `list_tabs` JSON.
- `browser://tab/{tabId}/console` — the tab's console/page-error buffer
  (the `console_log` data).
- `browser://tab/{tabId}/traffic` — the tab's traffic summary over its
  whole log plus its most recent 50 requests.
- `browser://tab/{tabId}/dialogs` — the tab's dialog log.

Each template's list callback enumerates the session's current tabs, so
`resources/list` surfaces a concrete URI per tab. An unknown `tabId` is
an error (`Unknown tabId: ...`). There is deliberately **no snapshot
resource**: reading one would mint snapshot refs as a side effect of a
read. Reads are counted (`mcp_resource_reads_total`, labeled by resource
and status) and logged like tool calls, but they are not tool calls and
do not enter the session log.
