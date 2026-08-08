# Tool reference

This file is hand-maintained. A future phase adds `scripts/gen-tool-docs.ts`
to generate it directly from the Zod schemas registered in `src/server.ts`,
so treat any drift between this file and `src/server.ts:71-243` as a bug in
the doc, not the code.

Every tool call is a standard MCP `tools/call` JSON-RPC request. Three
response shapes appear below:

- **JSON** — most tools return `{content: [{type: "text", text: "<JSON>"}]}`,
  where `<JSON>` is the pretty-printed result object.
- **Raw text** — `get_html` returns the page HTML directly as the text
  content, not JSON-wrapped.
- **Image** — `screenshot` returns `{content: [{type: "image", data: "<base64>", mimeType: "image/png"}]}`.

Two tools are gated behind env flags and are **not registered** — not merely
disabled — unless the operator opts in: `evaluate` (`ALLOW_EVALUATE=true`)
and `set_cookies`/`get_cookies` (`ALLOW_COOKIES=true`). A client that hasn't
opted in never sees them in `tools/list`.

## navigate

Registered at `src/server.ts:71-85`.

Navigate the browser to a URL.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | yes | — | Must parse as a URL (`z.string().url()`); rejected before the SSRF check even runs if it doesn't. |
| `waitUntil` | enum: `load` \| `domcontentloaded` \| `networkidle` | no | `domcontentloaded` | Passed straight to Playwright's `page.goto`. |

Return shape (`session.navigate`, `src/browser.ts:402-406`):

```json
{ "ok": true, "url": "https://example.com/", "status": 200 }
```

`status` is `null` if the navigation didn't produce a document response.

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

Registered at `src/server.ts:87-109`.

Navigate to a URL and capture the request/response log (method, URL, status,
headers, sizes, timing) plus an aggregated summary.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | yes | — | Same validation as `navigate`. |
| `waitUntil` | enum: `load` \| `domcontentloaded` \| `networkidle` | no | `networkidle` | Different default from `navigate`. |
| `settleMs` | integer, 0-30000 | no | `1500` | Extra wait after nav settles, so late XHR/fetch traffic gets captured. |
| `limit` | integer, 1-2000 | no | `200` | Max requests included in the response (full log still captured internally). |

Clears the session's traffic log before navigating (`src/browser.ts:462-473`).

Return shape (`boundedTraffic`, `src/server.ts:40-56`):

```json
{
  "finalUrl": "https://example.com/",
  "documentStatus": 200,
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

If the serialized payload would exceed `MAX_RESPONSE_BYTES`, `requests` is
halved repeatedly until it fits; `truncated: true` and `shownRequests`
reflect that.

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

## get_traffic

Registered at `src/server.ts:111-130`.

Return the currently accumulated request/response log (since the last
`clear_traffic` or `analyze_traffic` call). Optionally filter.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `urlContains` | string | no | — | Substring match against each entry's `url`. |
| `resourceType` | string | no | — | Exact match against Playwright's `resourceType` (e.g. `document`, `script`, `xhr`, `image`). |
| `limit` | integer, 1-2000 | no | `200` | Max requests returned. |

Return shape — same `boundedTraffic` envelope as `analyze_traffic` minus
`finalUrl`/`documentStatus`:

```json
{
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

`postData` (truncated to `MAX_POST_BODY_BYTES`) and `failure` appear on
entries where applicable.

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

## clear_traffic

Registered at `src/server.ts:132-140`.

Reset the traffic log. No input fields.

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

## click

Registered at `src/server.ts:142-156`.

Wait for a CSS selector to be visible, then click it.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `selector` | string | yes | — | CSS selector. |
| `timeoutMs` | integer, 0-60000 | no | `5000` | Applies to both the visibility wait and the click (`src/browser.ts:408-412`). |

Return shape: `{ "ok": true }`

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

Registered at `src/server.ts:158-172`.

Wait for a CSS selector to appear in the DOM before proceeding.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `selector` | string | yes | — | CSS selector. |
| `timeoutMs` | integer, 0-60000 | no | `5000` | |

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

## get_html

Registered at `src/server.ts:174-181`.

Return the current page's HTML (capped, with a truncation marker). No input
fields.

Return shape: **raw text**, not JSON — the HTML itself
(`session.getHtml`, `src/browser.ts:419-422`), truncated to
`MAX_RESPONSE_BYTES` with a trailing marker if it doesn't fit:

```
<html>...
[...TRUNCATED: showing 1048576 of 2400012 bytes...]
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

Registered at `src/server.ts:531-560`.

Capture a screenshot of the current page, or a single element when `ref` is
given. All fields are optional — a zero-arg call behaves exactly as it did
before P4 (full-viewport PNG).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | no | — | Snapshot ref — screenshot just that element instead of the page. `fullPage`/`clip` are ignored when set. |
| `fullPage` | bool | no | `false` | Capture the full scrollable page instead of just the viewport. |
| `clip` | `{x,y,width,height}` | no | — | Pixel region to capture. |
| `format` | enum: `png` \| `jpeg` | no | `png` | |
| `quality` | int 0-100 | no | — | `jpeg` only. |

*(`ref`/`fullPage`/`clip`/`format`/`quality` are all new in phase P4; the
tool existed pre-P4 as a zero-arg PNG-only screenshot. `ref` follows the
same snapshot lifecycle as `click_ref`/`fill`/etc. — see below.)*

Return shape: MCP **image** content block
(`session.screenshot`, `src/browser.ts:1076-1092`):

```json
{ "content": [{ "type": "image", "data": "<base64>", "mimeType": "image/png" }] }
```

`mimeType` is `image/jpeg` when `format: "jpeg"` is given.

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

Registered at `src/server.ts:189-201`, only when `ALLOW_EVALUATE=true`.

Run a JavaScript expression in the page and return the result.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `script` | string | yes | — | Passed to Playwright's `page.evaluate`. |

Return shape: `{ "result": <whatever the expression evaluates to> }`

Times out after `EVAL_TIMEOUT_MS` (default 5000ms); on timeout the page is
closed and replaced with a fresh one in the same context (cookies survive)
before the error is thrown (`src/browser.ts:424-447`).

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
context) and `navigate` (exfiltration channel), this is a lethal trifecta
(`src/server.ts:183-187`).

## set_cookies

Registered at `src/server.ts:213-233`, only when `ALLOW_COOKIES=true`.

Inject cookies into the browser context (e.g., for session login).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `cookies` | array of cookie objects | yes | — | See below. |
| `cookies[].name` | string | yes | — | |
| `cookies[].value` | string | yes | — | |
| `cookies[].domain` | string | yes | — | |
| `cookies[].path` | string | no | `/` | |

Return shape: `{ "ok": true, "count": <number of cookies set> }`
(`src/browser.ts:475-480`).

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
        { "name": "session", "value": "abc123", "domain": "example.com", "path": "/" }
      ]
    }
  }
}
```

**Gating flag: `ALLOW_COOKIES=true`.** Default off.

## get_cookies

Registered at `src/server.ts:506-513`, only when `ALLOW_COOKIES=true`.

Retrieve all cookies from the current context. No input fields.

Return shape: Playwright's `Cookie[]`
(`context.cookies()`, `src/browser.ts`) — each entry has `name`,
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

The tools below (added in phase P3) replace brittle CSS selectors with a
model-friendly **snapshot → ref → mutation → re-snapshot** cycle:

1. Call `snapshot` — get a compact text tree with a stable `ref` (`e1`,
   `e2`, …) on every addressable node.
2. Use the ref in a mutation tool (`click_ref`, `type`, `fill`,
   `hover_ref`, `select_option`, `drag`, `wait_for_ref`).
3. Any mutation (or a navigation) **invalidates** the ref map. Calling a
   ref-driven tool again without a fresh `snapshot` raises
   `Snapshot is stale — call snapshot again`.
4. Reads that do **not** mutate the page (`snapshot`, `wait_for_text`,
   `wait_for_load_state`, `extract_text`, `extract_markdown`,
   `console_log`, `screenshot`, `get_html`) do not invalidate the map.

Selector-based tools (`click`, `wait_for_selector`) remain available
unchanged — refs are additive.

## snapshot

Registered at `src/server.ts:186-202`.

Capture an accessibility-tree snapshot of the current page as indented
text. Each line is `<ref> <role> "<name>"`.

No input fields. Returns raw text (not JSON-wrapped).

Example response:

```
- e1 WebArea "Test Page"
  - e2 heading "Welcome"
  - e3 textbox "Search"
  - e4 button "Submit"
```

## click_ref

Registered at `src/server.ts:203-217`.

Click the element identified by a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | yes | — | A ref returned by the most recent `snapshot`. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget for the click. |

Return shape: `{ ok: true }`. Invalidates the snapshot on success.

## type

Registered at `src/server.ts:219-239`.

Type text via the keyboard, one key event at a time (fires real
`keydown`/`input`/`keyup` listeners, unlike `fill`). With `ref`, types
into that element; without it, types at whatever currently has focus.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | no | — | Snapshot ref. Omit to type at current focus. |
| `text` | string | yes | — | The text to type. |
| `clear` | bool | no | `false` | Clear the target's existing content first. |
| `pressEnter` | bool | no | `false` | Press Enter after typing. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Invalidates the snapshot.

## fill

Registered at `src/server.ts:241-256`.

Set a form field's value directly (faster than `type`, but skips per-key
events).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | yes | — | Snapshot ref. |
| `value` | string | yes | — | The value to set. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Invalidates the snapshot.

## hover_ref

Registered at `src/server.ts:258-272`.

Hover the mouse over the element identified by a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | yes | — | Snapshot ref. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Invalidates the snapshot.

## select_option

Registered at `src/server.ts:274-289`.

Select one or more options in a `<select>` identified by a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | yes | — | Snapshot ref (of the `<select>`). |
| `values` | string[] | yes | — | One or more option values to select. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true, selected: string[] }`. Invalidates the snapshot.

## press_key

Registered at `src/server.ts:291-303`.

Press a keyboard key or chord at whatever element currently has focus.
Examples: `Enter`, `Escape`, `Control+A`, `Meta+K`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `key` | string | yes | — | Playwright key syntax (see [keyboard docs](https://playwright.dev/docs/api/class-keyboard#keyboard-press)). |

Return shape: `{ ok: true }`. Invalidates the snapshot.

## drag

Registered at `src/server.ts:305-320`.

Drag the element at `fromRef` onto the element at `toRef`.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `fromRef` | string | yes | — | Source ref. |
| `toRef` | string | yes | — | Target ref. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Invalidates the snapshot.

## wait_for_ref

Registered at `src/server.ts:322-340`.

Wait for the element identified by a snapshot ref to reach a given state.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | yes | — | Snapshot ref. |
| `state` | enum | no | `visible` | `attached` / `visible` / `hidden` / `detached`. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Does **not** invalidate the snapshot.

## wait_for_text

Registered at `src/server.ts:342-356`.

Wait for the given text to appear (and be visible) anywhere on the page.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `text` | string | yes | — | Literal text to wait for. |
| `timeoutMs` | int 0-60000 | no | 5000 | Wait budget. |

Return shape: `{ ok: true }`. Does not invalidate the snapshot.

## wait_for_load_state

Registered at `src/server.ts:358-372`.

Wait for the page to reach a given load state.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `state` | enum | no | `load` | `load` / `domcontentloaded` / `networkidle`. |
| `timeoutMs` | int 0-60000 | no | `NAV_TIMEOUT_MS` | Wait budget. |

Return shape: `{ ok: true }`. Does not invalidate the snapshot.

## back

Registered at `src/server.ts:374-381`. Navigate back in browser history.
No input.

Return shape: `{ ok: boolean, url: string, status: number | null }`.
Invalidates the snapshot.

## forward

Registered at `src/server.ts:383-390`. Navigate forward in browser
history. No input.

Return shape: same as `back`. Invalidates the snapshot.

## reload

Registered at `src/server.ts:392-399`. Reload the current page. No input.

Return shape: same as `back`. Invalidates the snapshot.

## extract_text

Registered at `src/server.ts:410-423`.

Return whitespace-normalized visible text — the whole page, or a single
element when `ref` is given.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | no | (whole page) | Snapshot ref. |

Return shape: raw text (not JSON-wrapped). Does not invalidate the
snapshot.

## extract_markdown

Registered at `src/server.ts:425-437`.

Convert the page (or a single element when `ref` is given) to Markdown
via `turndown`. Preserves headings, links, lists, tables.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | no | (whole page) | Snapshot ref. |

Return shape: raw text (not JSON-wrapped). Does not invalidate the
snapshot.

## console_log

Registered at `src/server.ts:439-452`.

Return buffered browser `console.*` messages and uncaught page errors,
optionally only those after a given event id.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `since` | int ≥0 | no | (all) | Return only entries with `id > since`. |

The console buffer is per-session, bounded by `MAX_CONSOLE_EVENTS`
(default 500). Return shape: `ConsoleEvent[]` where each entry is
`{ id, type, text, ts }`. `type` is one of `console`'s subtypes (`log`,
`warn`, `error`, `debug`, `info`, …) or `pageerror` for uncaught
exceptions.

Does not invalidate the snapshot.

*(P4: takes an optional `tabId` — defaults to the active tab — so console
events can be read from a specific tab without switching to it.)*

---

# Multi-tab, storage state, downloads/uploads, PDF (P4)

The tools below round out the Playwright surface: multiple tabs per
session, saving/restoring cookies across sessions, downloading and
uploading files, and PDF export. All additive — every tool above keeps
working unchanged, and (unless it takes its own `tabId`) continues to
operate on whatever tab is currently *active*.

`get_traffic` also gained an optional `tabId` field in P4 (defaults to the
active tab), same as `console_log` above — not repeated as its own section.

## new_tab

Registered at `src/server.ts:463-474`.

Open a new browser tab, optionally navigating it to a URL. The new tab
becomes active — subsequent tool calls (click, snapshot, navigate, ...)
target it until `switch_tab` changes that. A page the browser opens itself
(`target="_blank"`, `window.open()`) is also auto-adopted as a tab this same
way, but does **not** become active — use `list_tabs`/`switch_tab` to find
and focus it.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `url` | string (URL) | no | — | If given, navigated immediately after the tab opens (same validation as `navigate`). |

Return shape (`session.newTab`, `src/browser.ts:804-815`):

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

Registered at `src/server.ts:476-483`.

List all open tabs in this session. No input fields.

Return shape (`session.listTabs`, `src/browser.ts:817-826`):

```json
[
  { "tabId": "a1b2c3d4", "url": "https://example.com/", "title": "Example Domain", "active": true },
  { "tabId": "e5f6a7b8", "url": "about:blank", "title": "", "active": false }
]
```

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

Registered at `src/server.ts:485-496`.

Make the given tab the active tab — every tool that doesn't take its own
`tabId` (click, snapshot, navigate, screenshot, ...) targets whichever tab
is active.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string | yes | — | From `new_tab` or `list_tabs`. |

Return shape: `{ "ok": true, "tabId": "<tabId>" }` (`session.switchTab`,
`src/browser.ts:828-832`). Throws `Unknown tabId: ...` if it doesn't exist.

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

Registered at `src/server.ts:498-509`.

Close the given tab.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string | yes | — | From `new_tab` or `list_tabs`. |

Return shape: `{ "ok": true }` (`session.closeTab`, `src/browser.ts:834-845`).
**Refuses to close the last remaining tab** — throws `Cannot close the last
remaining tab` instead, so a session can never end up with zero tabs. If the
closed tab was active, the active tab moves to whichever tab is now first in
iteration order.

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

Registered at `src/server.ts:566-580`.

Return the most recently downloaded file in a tab (default: the active tab)
as base64. A download is captured automatically whenever the page triggers
one (e.g. clicking a download link) — there's no separate "start download"
tool.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `tabId` | string | no | active tab | Which tab's downloads to read. |

Return shape (`session.downloadFile`, `src/browser.ts:1163-1179`), one of:

```json
{ "filename": "report.pdf", "sizeBytes": 45213, "contentBase64": "..." }
```

```json
{ "error": "Download exceeds MAX_DOWNLOAD_BYTES (10485760 bytes)", "sizeBytes": 52428800 }
```

The second shape is returned (not thrown) when the file exceeds
`MAX_DOWNLOAD_BYTES` (default 10MB) — the file itself is still saved to the
session's temp dir, just not read into memory and returned. Throws `No
downloads recorded for this tab` if the tab has never triggered a download.
Downloaded files are removed when the session closes.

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

Registered at `src/server.ts:582-605`.

Upload one or more in-memory files into a `<input type=file>` identified by
a snapshot ref.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `ref` | string | yes | — | Snapshot ref of the file input. |
| `files` | array | yes | — | See below. At least one entry. |
| `files[].name` | string | yes | — | Filename presented to the page. |
| `files[].contentBase64` | string | yes | — | File content, base64-encoded. |
| `files[].mimeType` | string | no | `application/octet-stream` | |

Return shape (`session.upload`, `src/browser.ts:1183-1201`):

```json
{ "ok": true, "count": 1, "totalBytes": 4096 }
```

Throws if the combined size of `files` exceeds `MAX_UPLOAD_TOTAL_BYTES`
(default 10MB). `ref` must come from the most recent `snapshot` call, same
lifecycle rule as `click_ref`/`fill`/etc. Invalidates the snapshot on
success.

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
      "files": [{ "name": "avatar.png", "contentBase64": "iVBORw0KG...", "mimeType": "image/png" }]
    }
  }
}
```

No gating flag.

## pdf

Registered at `src/server.ts:609-625`.

Render the current page to a PDF.

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `format` | enum | no | `Letter` | `A4` \| `Letter` \| `Legal` \| `Tabloid` \| `Ledger` \| `A0` \| `A1` \| `A2` \| `A3` \| `A5` \| `A6`. |
| `landscape` | bool | no | `false` | |

Return shape (`session.pdf`, `src/browser.ts:1206-1214`):

```json
{ "format": "Letter", "sizeBytes": 82134, "contentBase64": "JVBERi0xLjQ..." }
```

Chromium-only (Playwright's `page.pdf()` throws on other engines — not a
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

Registered at `src/server.ts:659-672`, only when `ALLOW_COOKIES=true`.

Export the browser context's storage state (cookies + a per-origin
localStorage inventory) as a JSON string. No input fields.

Return shape: **raw text** (not JSON-wrapped) — the JSON string itself
(`session.saveState`, `src/browser.ts:1136-1138`). The tool response's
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

Registered at `src/server.ts:674-687`, only when `ALLOW_COOKIES=true`.

Restore cookies from a JSON storageState string produced by `save_state`
(in this session or another one — that's the point).

| Field | Type | Required | Default | Notes |
|:--|:--|:--|:--|:--|
| `state` | string | yes | — | A JSON string as returned by `save_state`. |

Return shape (`session.loadState`, `src/browser.ts:1140-1154`):

```json
{ "ok": true, "cookies": 3, "origins": 1 }
```

`cookies` and `origins` are counts read from the parsed input, not
confirmation of what was actually applied. **Only cookies are restored** —
`origins[].localStorage` entries are counted and reported but not written:
Playwright only seeds localStorage from a `storageState` value passed to
`newContext()`/`newPage()` at *creation* time, and there's no public API to
inject it into an already-open context afterwards. A page whose login
relies on localStorage (not just cookies) will not come back just from this.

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
