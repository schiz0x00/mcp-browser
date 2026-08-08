import { chromium, Browser, BrowserContext, Locator, Page, Request, Response } from "playwright-core";
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { randomBytes } from "node:crypto";
import { mkdtempSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import TurndownService from "turndown";
import { config } from "./config";
import * as metrics from "./metrics";

export type WaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface CookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
}

/** One `console.*` call or uncaught page error, for the console_log tool. */
export interface ConsoleEvent {
  id: number;
  type: string;
  text: string;
  ts: number;
}

export interface TrafficEntry {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  sizeBytes?: number;
  timingMs?: number;
  failure?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface TrafficSummary {
  totalRequests: number;
  byResourceType: Record<string, number>;
  byStatus: Record<string, number>;
  totalBytes: number;
  totalBytesIsPartial: boolean;
  domains: string[];
  failures: { url: string; failure: string }[];
}

// ---------------------------------------------------------------------------
// Truncation helpers (finding 3, 7, 17)
// ---------------------------------------------------------------------------

/** Truncate `text` to at most `maxBytes` UTF-8 bytes, appending a visible marker. */
export function truncateText(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  // Walk back from the byte cap to the nearest character boundary: a byte at
  // the boundary index that IS a continuation byte (10xxxxxx) means we're
  // mid-character, so back up until we land past the last fully-included
  // character. At most 3 iterations (longest UTF-8 sequence is 4 bytes).
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  const head = buf.subarray(0, cut).toString("utf8");
  return `${head}\n[...TRUNCATED: showing ${cut} of ${buf.length} bytes...]`;
}

/**
 * Push onto a ring buffer capped at `cap` entries, dropping the oldest.
 * Note: kept as push+shift by design — consumers iterate `entry.traffic` as
 * an insertion-ordered array (summarize, filter-by-substring in
 * get_traffic), which a head-offset circular buffer would break. At
 * cap=1000 the O(n) shift is negligible.
 */
export function pushBounded<T>(buf: T[], item: T, cap: number): void {
  buf.push(item);
  if (buf.length > cap) buf.shift();
}

// ---------------------------------------------------------------------------
// Log redaction — strip known-sensitive header keys and URL query params
// before anything reaches console.*. Deep-redacts plain objects/arrays only;
// Buffer/Date/URL/Error/other class instances pass through structurally
// intact (recursing into their internals would either do nothing or corrupt
// them — see the isPlainObject check below).
// ---------------------------------------------------------------------------

const REDACT_KEYS = new Set(["authorization", "cookie", "set-cookie", "x-api-key", "proxy-authorization"]);
const REDACT_QUERY_PARAMS = new Set(["token", "apikey", "api_key", "access_token", "refresh_token"]);

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && Object.getPrototypeOf(x) === Object.prototype;
}

/** Redact sensitive query-string params from a URL string. Used directly for
 * logging URLs (e.g. the CDP endpoint) that might carry a token in the query. */
export function redactUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl; // not a parseable absolute URL — nothing to redact
  }
  for (const key of [...url.searchParams.keys()]) {
    if (REDACT_QUERY_PARAMS.has(key.toLowerCase())) url.searchParams.set(key, "[REDACTED]");
  }
  return url.toString();
}

// Finds http(s) URLs embedded in free text (e.g. an Error message like
// "Navigation blocked: ... (at https://evil.com/?token=abc)") and redacts
// each one's query params. Excludes ")"/quote/whitespace from the match so
// the common "(at <url>)" error-message shape doesn't swallow the paren.
const URL_IN_TEXT = /https?:\/\/[^\s)"']+/gi;
function redactUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (m) => redactUrl(m));
}

/** Deep-redact known-sensitive header keys (case-insensitive) and, for
 * Errors, URL query params embedded in the message. Recurses into plain
 * objects and arrays only. Strings pass through as-is (redaction is
 * header/param level, not free-text scanning, except inside Error.message). */
export function redact(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    return { name: value.name, message: redactUrlsInText(value.message), stack: value.stack };
  }
  if (Array.isArray(value)) return value.map(redact);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACT_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : redact(v);
    }
    return out;
  }
  return value; // number, boolean, null, undefined, Buffer, Date, URL, other class instances
}

// ---------------------------------------------------------------------------
// SSRF guard (finding 5)
// ---------------------------------------------------------------------------

const BLOCKED_IPS = new BlockList();
// IPv4: this-network, private, CGNAT, loopback, link-local, IETF/protocol,
// documentation (TEST-NET-*), 6to4 relay, benchmarking, multicast, reserved.
// net.BlockList also matches these against the embedded v4 address of any
// IPv4-mapped IPv6 address (::ffff:a.b.c.d) automatically.
for (const [addr, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_IPS.addSubnet(addr, prefix, "ipv4");
}
// IPv6: unspecified, loopback, link-local, unique-local (CGNAT equivalent),
// multicast, documentation range.
for (const [addr, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fe80::", 10],
  ["fc00::", 7],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const) {
  BLOCKED_IPS.addSubnet(addr, prefix, "ipv6");
}

/** Pure suffix-match check, exported for tests. Empty allowlist = allow all. */
export function hostAllowedBySuffix(host: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  const lower = host.toLowerCase();
  return allowlist.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

/**
 * Pure(ish) predicate shared by `assertUrlAllowed` (call-site check, thrown
 * error) and `BrowserSession`'s per-context route handler (redirect-chain
 * check, one function so the two can't drift apart). Returns `null` when
 * `rawUrl` is allowed, or a human-readable reason string when it isn't.
 *
 * Blocks non-http(s) schemes (file:, javascript:, data:, ...), SSRF to
 * private/loopback/link-local/CGNAT/multicast/reserved IPs (including the
 * CDP control endpoint itself and cloud metadata services), and anything
 * outside URL_ALLOWLIST when that's configured.
 */
export async function checkUrlAllowed(rawUrl: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return `Invalid URL: ${rawUrl}`;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `URL scheme not allowed: ${url.protocol}`;
  }

  if (!hostAllowedBySuffix(url.hostname, config.urlAllowlist)) {
    return `Host not permitted by URL_ALLOWLIST: ${url.hostname}`;
  }

  if (config.allowPrivateIps) return null;

  // WHATWG URL keeps brackets around IPv6 literals in `.hostname` (e.g.
  // "[::1]"); dns.lookup needs the bare address to recognize it as a literal.
  const lookupHost =
    url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;

  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(lookupHost, { all: true, verbatim: true });
  } catch {
    return `DNS resolution failed for host: ${url.hostname}`;
  }

  for (const { address, family } of addresses) {
    const fam = family === 6 ? "ipv6" : "ipv4";
    if (BLOCKED_IPS.check(address, fam)) {
      return `URL host "${url.hostname}" resolves to a blocked address: ${address}`;
    }
  }
  return null;
}

/**
 * Guard used by both `navigate` and `analyzeTraffic` before the browser is
 * pointed at a URL — gives a clean, immediate error for the common case
 * (bad URL passed straight in) before any browser work happens. This alone
 * is not sufficient: Chrome follows redirects on its own, so a URL that
 * passes this check can still 302 into a blocked address. `BrowserSession`
 * installs a `context.route()` handler (see `installSsrfGuard`) that reruns
 * `checkUrlAllowed` on every navigation request — including ones reached by
 * a redirect this function never saw — as defense in depth.
 *
 * ponytail: each check (this one, and the route handler's per-navigation
 * rerun) does its own DNS lookup right before Chrome connects, so redirects
 * are now covered — but a rebind of the DNS record between *that* lookup
 * and Chrome's own connect for the same request is still a gap (classic DNS
 * rebinding, now with a much smaller window since it's rerun per hop
 * instead of once at the start). Best-effort, not airtight; pin the
 * resolved IP for the request if this ever needs to be watertight.
 */
export async function assertUrlAllowed(rawUrl: string): Promise<void> {
  const reason = await checkUrlAllowed(rawUrl);
  if (reason) {
    metrics.ssrfBlocks.inc();
    throw new Error(reason);
  }
}

// ---------------------------------------------------------------------------
// Shared Browser connection (one CDP process) behind a promise mutex
// (finding 2). Per-session BrowserContext/Page/traffic (finding 1).
// ---------------------------------------------------------------------------

let sharedBrowser: Browser | undefined;
let connectPromise: Promise<Browser> | undefined;

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  if (!connectPromise) {
    metrics.browserReconnects.inc();
    connectPromise = chromium
      .connectOverCDP(config.cdpUrl)
      .then((b) => {
        sharedBrowser = b;
        return b;
      })
      .finally(() => {
        connectPromise = undefined;
      });
  }
  return connectPromise;
}

/** Best-effort eager connect, used at server boot; safe to call repeatedly. */
export async function connectBrowser(): Promise<void> {
  await getBrowser();
}

export function isBrowserConnected(): boolean {
  return !!sharedBrowser && sharedBrowser.isConnected();
}

// ---------------------------------------------------------------------------
// Response size measurement — content-length first, full-body read only as
// a bounded fallback (see measureResponseSize).
// ---------------------------------------------------------------------------

const TEXT_LIKE_CONTENT_TYPE = /^text\/|^application\/(json|javascript|xml|xhtml\+xml)\b|[+/]json\b|[+/]xml\b/i;

/** Exported for tests: the content-type policy half of measureResponseSize. */
export function looksTextLike(contentType: string | undefined): boolean {
  return TEXT_LIKE_CONTENT_TYPE.test(contentType ?? "");
}

/**
 * Best-effort response size, biased against ever buffering a large body.
 * content-length is free (just a header) and covers the overwhelming
 * majority of responses. Only for the content-length-less remainder
 * (chunked/compressed responses) do we consider a full `response.body()`
 * read — and only when the content-type looks text-like, which keeps this
 * off the video/image/font/download path where unbounded buffering
 * actually hurt. Even then, a result bigger than maxBodyMeasureBytes is
 * thrown away (reported as unknown) rather than kept, so one huge chunked
 * JSON/text reply can't get counted as if it were cheap to hold — the read
 * itself still happens once (Playwright's body() has no partial/streaming
 * form), so this bounds what we *report and retain*, not the single
 * transient read.
 */
async function measureResponseSize(
  response: Response,
  headers: Record<string, string>
): Promise<number | undefined> {
  const cl = headers["content-length"];
  if (cl !== undefined) {
    const n = Number(cl);
    if (Number.isFinite(n) && n >= 0) return n;
  }

  if (!looksTextLike(headers["content-type"])) return undefined;

  try {
    const body = await response.body();
    return body.length <= config.maxBodyMeasureBytes ? body.length : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Accessibility snapshot -> ref map (P3).
//
// `page.accessibility.snapshot()` — what the original plan for this phase
// was written against — was removed in Playwright 1.57 after a three-year
// deprecation window (verified against this repo's installed playwright-core
// 1.62.1: no `accessibility` property on Page/Frame at all). The public,
// documented replacement is `page.ariaSnapshot({mode: "ai"})`: it returns
// YAML-ish text already annotated with `[ref=eN]` markers on every
// interactable/visible node — literally the format Playwright's own MCP
// server hands to models, so this is *closer* to "same shape Playwright-MCP
// prompts already expect" than the plan's original hand-rolled walker
// would've been.
//
// There is no public API to resolve a `[ref=eN]` token back into a Locator
// (that lives behind Playwright's internal, undocumented _snapshotForAI
// machinery — the exact kind of fragile-on-minor-bumps dependency the plan
// says to avoid). So `buildRefMap` below re-derives a Locator per ref
// itself instead: role + accessible name is enough to build a durable
// `getByRole(role, {name}).nth(k)` locator, where `k` is that (role, name)
// pair's ordinal position in the snapshot's top-to-bottom traversal order —
// the same order `getByRole` itself matches elements in, so the nth-index
// lines up without needing real parent/child structure.
// ---------------------------------------------------------------------------

// Confirmed empirically against a live Chromium (not just from docs):
// Playwright's role-selector engine matches zero elements for these three
// structural roles, even though they show up constantly in ariaSnapshot
// output (every plain, semantically-void `<div>` renders as `generic`).
// Nodes with these roles still appear in the returned snapshot text for
// context — they just get no ref/locator, same treatment as a node with no
// role at all (ponytail rule: skip rather than assign a bogus ref).
const UNQUERYABLE_ROLES = new Set(["generic", "none", "presentation"]);

// Matches one line of `page.ariaSnapshot({mode:"ai"})` output, e.g.:
//   - textbox "Username" [ref=e5]
//   - link "a link" [ref=e10] [cursor=pointer]:
//   - paragraph [ref=e3]: Some intro text.
// Plain text runs (`- text: Username`) and nested metadata lines
// (`- /url: /x`) don't have a role token in this position and simply don't
// match — skipped by the `if (!m) continue` in buildRefMap below.
const SNAPSHOT_LINE_RE = /^\s*- ([a-zA-Z][a-zA-Z0-9]*)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s*\[[^\]]*\])*)/;
// Ref tokens are plain `eN` only on a page's first-ever navigation; every
// navigation after that gets a `f<frameSeq>eN` prefix (Playwright's own
// anti-staleness scheme — confirmed empirically, not documented anywhere),
// so this deliberately doesn't assume a fixed `e\d+` shape and just takes
// whatever's between `ref=` and `]`.
const REF_ATTR_RE = /\[ref=([^\]]+)\]/;

/** Reverses the backslash-escaping ariaSnapshot applies to quoted names
 * (e.g. `Say \"hi\"` -> `Say "hi"`). */
function unescapeSnapshotName(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

/** Collapse all whitespace runs (including newlines) to a single space and
 * trim. Used by extractText — raw innerText is full of layout whitespace. */
function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Multi-tab (P4). Everything that used to be one page's worth of session
// state (traffic log, console buffer, ref map, SSRF per-nav host cache) now
// lives in a PageEntry keyed by a random tabId, so each tab gets its own
// independent copy. BrowserSession.active() returns the PageEntry for
// activeTabId — the tab every pre-P4 method (which has no tabId of its own)
// implicitly operates on, which is what keeps single-tab behavior unchanged.
// ---------------------------------------------------------------------------

/** A file saved by context.on('download'); see installDownloadHandler. */
interface DownloadRecord {
  filename: string;
  path: string;
  sizeBytes: number;
}

interface PageEntry {
  page: Page;
  traffic: TrafficEntry[];
  counter: number;
  byRequest: WeakMap<Request, TrafficEntry>;
  /** Set by installSsrfGuard just before route.abort(), read by gotoGuarded
   * to turn Chrome's generic ERR_BLOCKED_BY_CLIENT into a clear error. */
  lastBlockedNavigation: { url: string; reason: string } | undefined;
  /** Hosts already re-verified by installSsrfGuard for this tab's current
   * top-level navigation. Cleared on framenavigated (main frame only). */
  seenHostsThisNav: Set<string>;
  /** console/pageerror ring buffer for the console_log tool. */
  consoleEvents: ConsoleEvent[];
  consoleCounter: number;
  /** ref -> Locator built by the last snapshot() call on this tab. */
  refMap: Map<string, Locator>;
  snapshotStale: boolean;
  /** Files saved from this tab by context.on('download'); newest last —
   * downloadFile() reads .at(-1). ponytail: unbounded per tab — only the
   * array of small metadata records, but the files themselves stay on disk
   * (in tempDir) until session close, so a page that triggers many
   * downloads can fill it. No MAX_DOWNLOADS_COUNT exists to cap this; add
   * one (evicting + deleting the oldest file) if that becomes a real DoS
   * vector. */
  downloads: DownloadRecord[];
}

/** Shape of JSON.parse'd context.storageState() output, as produced by
 * saveState() and consumed by loadState(). Only the fields loadState reads
 * are declared. */
interface StorageState {
  cookies?: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Strict" | "Lax" | "None";
  }>;
  origins?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

class BrowserSession {
  readonly id: string;
  readonly context: BrowserContext;
  /** Per-session scratch dir for downloaded files; removed in close(). */
  readonly tempDir: string;
  private pages: Map<string, PageEntry> = new Map();
  private activeTabId: string;
  /** Counter for download destination filenames — session-wide (not
   * per-tab), so two tabs downloading concurrently never collide. */
  private downloadCounter = 0;

  constructor(id: string, context: BrowserContext, page: Page) {
    this.id = id;
    this.context = context;
    this.tempDir = mkdtempSync(join(tmpdir(), "mcp-browser-"));
    this.installSsrfGuard();
    this.installDownloadHandler();
    this.installPopupHandler();
    this.activeTabId = this.registerPage(page);
  }

  /** The PageEntry for the currently-active tab. Every method that predates
   * P4 (and so takes no tabId of its own) operates on this. */
  private active(): PageEntry {
    const entry = this.pages.get(this.activeTabId);
    if (!entry) throw new Error(`internal error: active tab ${this.activeTabId} not found`);
    return entry;
  }

  /** Look up a tab by id, throwing a caller-facing error if it doesn't exist
   * (already closed, or never existed) — used by every tool that takes an
   * explicit tabId. */
  private requireTab(tabId: string): PageEntry {
    const entry = this.pages.get(tabId);
    if (!entry) throw new Error(`Unknown tabId: ${tabId}`);
    return entry;
  }

  private findTabIdByPage(page: Page): string | undefined {
    for (const [tabId, entry] of this.pages) {
      if (entry.page === page) return tabId;
    }
    return undefined;
  }

  private findEntryByPage(page: Page): PageEntry | undefined {
    const tabId = this.findTabIdByPage(page);
    return tabId !== undefined ? this.pages.get(tabId) : undefined;
  }

  private makeEntry(page: Page): PageEntry {
    return {
      page,
      traffic: [],
      counter: 0,
      byRequest: new WeakMap(),
      lastBlockedNavigation: undefined,
      seenHostsThisNav: new Set(),
      consoleEvents: [],
      consoleCounter: 0,
      refMap: new Map(),
      snapshotStale: true,
      downloads: [],
    };
  }

  /** Track a Page as a new tab: mint a tabId, attach listeners, register it.
   * Idempotent — if `page` is already tracked (the context's own 'page'
   * event and an explicit newPage() call can both resolve to the same Page,
   * see installPopupHandler), returns the existing tabId instead of
   * double-registering. Does not change activeTabId. */
  private registerPage(page: Page): string {
    const existing = this.findTabIdByPage(page);
    if (existing !== undefined) return existing;
    const tabId = randomBytes(4).toString("hex");
    this.pages.set(tabId, this.makeEntry(page));
    this.attachListeners(page, tabId);
    return tabId;
  }

  /**
   * Installed on the *context*, not the page: context.route() applies to
   * every current and future page in it (every tab), so this survives both
   * recreatePage() and new tabs without needing to be reinstalled. Defense
   * in depth against redirects — assertUrlAllowed only ever sees the URL the
   * caller passed in, but Chrome follows redirects on its own, so this
   * reruns the same check on every navigation Chrome actually makes,
   * including hops assertUrlAllowed never saw.
   */
  private installSsrfGuard(): void {
    if (config.allowPrivateIps) return; // guard fully disabled, same as assertUrlAllowed's early return
    this.context.route("**/*", async (route) => {
      const request = route.request();
      // Which tab this request belongs to — used to scope the per-nav host
      // cache and the friendly-error handoff to gotoGuarded. request.frame()
      // throws for requests with no associated frame (e.g. a service
      // worker); the entry can also legitimately be not-yet-registered for
      // a popup's very first navigation request, since Playwright's context
      // 'page' event (installPopupHandler) only fires once that request has
      // already started (see its doc comment). Either way, a missing entry
      // just skips those two niceties — the abort/continue decision below
      // is unaffected, so the guard itself never weakens.
      let entry: PageEntry | undefined;
      try {
        entry = this.findEntryByPage(request.frame().page());
      } catch {
        entry = undefined;
      }

      if (request.isNavigationRequest()) {
        const reason = await checkUrlAllowed(request.url());
        if (reason) {
          metrics.ssrfBlocks.inc();
          if (entry) entry.lastBlockedNavigation = { url: request.url(), reason };
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
        return;
      }

      // ponytail: subresources are re-checked per novel *host*, not per
      // request — once a host clears this navigation, further requests to it
      // are a free route.continue(). Closes the "page loads clean, then its
      // own JS fetches 169.254.169.254" hole a navigation-only check misses,
      // at the cost of one DNS lookup per novel host per page load. Scoped
      // per-tab via entry.seenHostsThisNav now that a session can have more
      // than one page open at once (P4).
      let url: URL;
      try {
        url = new URL(request.url());
      } catch {
        await route.continue(); // unparseable — not a network SSRF vector
        return;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        // data:, blob:, chrome-extension:, filesystem:, etc. — inline/local
        // resources with no DNS/network component. checkUrlAllowed rejects
        // every non-http(s) scheme unconditionally, so routing these through
        // it would abort ordinary inline images/fonts on every page.
        await route.continue();
        return;
      }
      if (entry?.seenHostsThisNav.has(url.hostname)) {
        await route.continue();
        return;
      }
      const reason = await checkUrlAllowed(request.url());
      if (reason) {
        metrics.ssrfBlocks.inc();
        await route.abort("blockedbyclient");
        return;
      }
      entry?.seenHostsThisNav.add(url.hostname);
      await route.continue();
    });
  }

  /** Save downloads to tempDir, attributed to whichever tab triggered them
   * (context.on('download') fires context-wide, across every tab). */
  private installDownloadHandler(): void {
    this.context.on("download", async (download) => {
      const entry = this.findEntryByPage(download.page());
      if (!entry) return; // page not tracked — nothing to attribute this to
      const filename = download.suggestedFilename();
      const destPath = join(this.tempDir, `${++this.downloadCounter}-${filename}`);
      try {
        // saveAs() works over a remote CDP connection; download.path() does
        // not (throws "The method throws when connected remotely").
        await download.saveAs(destPath);
        const st = await fsp.stat(destPath);
        entry.downloads.push({ filename, path: destPath, sizeBytes: st.size });
      } catch {
        /* download failed or was canceled mid-save — nothing to record */
      }
    });
  }

  /** Auto-adopt popups (target="_blank", window.open) as a new tab. This
   * fires for every new page in the context, not just popups —
   * registerPage()'s idempotency guard is what keeps that from
   * double-registering pages this session already created itself (newTab(),
   * the constructor). Deliberately does not touch activeTabId: a popup
   * showing up mid-task shouldn't yank the active tab out from under
   * whatever the caller is currently driving — use list_tabs/switch_tab to
   * find and focus it. */
  private installPopupHandler(): void {
    this.context.on("page", (page) => {
      this.registerPage(page);
    });
  }

  // Indirection so TS doesn't narrow the read via same-function control-flow
  // analysis from the `= undefined` a few lines up in gotoGuarded — the
  // route handler can reassign this field asynchronously, mid-`await`,
  // which that analysis can't see.
  private takeLastBlockedNavigation(entry: PageEntry): { url: string; reason: string } | undefined {
    const blocked = entry.lastBlockedNavigation;
    entry.lastBlockedNavigation = undefined;
    return blocked;
  }

  /** page.goto wrapped so a route.abort() from installSsrfGuard surfaces as
   * a readable error instead of Playwright's generic net::ERR_BLOCKED_BY_CLIENT.
   * Always targets the active tab. */
  private async gotoGuarded(url: string, waitUntil: WaitUntil) {
    const entry = this.active();
    entry.lastBlockedNavigation = undefined;
    try {
      return await entry.page.goto(url, { waitUntil, timeout: config.navTimeoutMs });
    } catch (err) {
      const blocked = this.takeLastBlockedNavigation(entry);
      if (blocked) {
        throw new Error(`Navigation blocked: ${blocked.reason} (at ${blocked.url})`);
      }
      throw err;
    }
  }

  private pushTraffic(entry: PageEntry, item: TrafficEntry) {
    pushBounded(entry.traffic, item, config.maxTrafficEntries);
  }

  private pushConsole(entry: PageEntry, item: ConsoleEvent) {
    pushBounded(entry.consoleEvents, item, config.maxConsoleEvents);
  }

  /** Wire up all per-page event listeners for one tab. `entry` is captured
   * once via closure (not re-looked-up per event) so trailing events fired
   * while a page is closing still land somewhere sane even after `tabId`
   * has been removed from `this.pages` by closeTab(). Must be called after
   * `this.pages.set(tabId, ...)`. */
  private attachListeners(p: Page, tabId: string) {
    const entry = this.pages.get(tabId);
    if (!entry) throw new Error(`internal error: no PageEntry for tab ${tabId}`);

    p.on("framenavigated", (frame) => {
      if (frame === p.mainFrame()) {
        entry.seenHostsThisNav.clear();
        this.invalidateSnapshot(entry);
      }
    });
    p.on("request", (request) => {
      const rawPostData = request.postData() ?? undefined;
      const trafficEntry: TrafficEntry = {
        id: ++entry.counter,
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        requestHeaders: request.headers(),
        postData:
          rawPostData !== undefined ? truncateText(rawPostData, config.maxPostBodyBytes) : undefined,
        startedAt: Date.now(),
      };
      entry.byRequest.set(request, trafficEntry);
      this.pushTraffic(entry, trafficEntry);
    });

    p.on("response", async (response) => {
      const trafficEntry = entry.byRequest.get(response.request());
      if (!trafficEntry) return;
      trafficEntry.status = response.status();
      trafficEntry.statusText = response.statusText();
      try {
        trafficEntry.responseHeaders = await response.allHeaders();
        trafficEntry.mimeType = trafficEntry.responseHeaders["content-type"];
        trafficEntry.sizeBytes = await measureResponseSize(response, trafficEntry.responseHeaders);
      } catch {
        /* response can be gone after a redirect/navigation */
      }
    });

    p.on("requestfinished", (request) => {
      const trafficEntry = entry.byRequest.get(request);
      if (!trafficEntry) return;
      const t = request.timing();
      if (t && t.responseEnd >= 0) trafficEntry.timingMs = Math.round(t.responseEnd);
      trafficEntry.finishedAt = Date.now();
    });

    p.on("requestfailed", (request) => {
      const trafficEntry = entry.byRequest.get(request);
      if (!trafficEntry) return;
      trafficEntry.failure = request.failure()?.errorText ?? "unknown";
      trafficEntry.finishedAt = Date.now();
    });

    p.on("console", (msg) => {
      this.pushConsole(entry, { id: ++entry.consoleCounter, type: msg.type(), text: msg.text(), ts: Date.now() });
    });
    p.on("pageerror", (err) => {
      this.pushConsole(entry, { id: ++entry.consoleCounter, type: "pageerror", text: err.message, ts: Date.now() });
    });
  }

  /** Close a wedged page and open a fresh one in the same context (cookies
   * survive), in place for the given tab. */
  private async recreatePage(tabId: string): Promise<void> {
    const entry = this.pages.get(tabId);
    if (!entry) return; // tab was closed while the wedged call was in flight
    const old = entry.page;
    entry.page = await this.context.newPage();
    this.attachListeners(entry.page, tabId);
    this.invalidateSnapshot(entry); // cached ref Locators are bound to the old (closing) page
    await old.close().catch(() => {});
  }

  async navigate(url: string, waitUntil: WaitUntil = "domcontentloaded") {
    await assertUrlAllowed(url);
    // TODO: SSRF_PIN_IP=true wiring pending — config.ssrfPinIp exists
    // (config.ts) but navigate/analyzeTraffic don't yet resolve-and-pin the
    // IP for this request. Would close the residual DNS-rebind window noted
    // on assertUrlAllowed's doc comment above; not wired because it needs a
    // per-request Host-header rewrite (context-wide setExtraHTTPHeaders
    // affects every request in the context, not just this one) and breaks
    // SNI-dependent virtual hosting when it lands. Off by default either way.
    const resp = await this.gotoGuarded(url, waitUntil);
    this.invalidateSnapshot();
    return { ok: true, url: this.active().page.url(), status: resp?.status() ?? null };
  }

  async click(selector: string, timeoutMs: number) {
    const entry = this.active();
    await entry.page.waitForSelector(selector, { timeout: timeoutMs, state: "visible" });
    await entry.page.click(selector, { timeout: timeoutMs });
    this.invalidateSnapshot();
    return { ok: true };
  }

  async waitForSelector(selector: string, timeoutMs: number) {
    await this.active().page.waitForSelector(selector, { timeout: timeoutMs });
    return { ok: true };
  }

  // -------------------------------------------------------------------
  // Multi-tab (P4). newTab()/listTabs()/switchTab()/closeTab() are the only
  // tab-management surface; every other method still implicitly targets
  // `this.active()`, so single-tab behavior (the default) is unchanged.
  // -------------------------------------------------------------------

  /** Open a new tab, optionally navigating it, and make it active. */
  async newTab(url?: string): Promise<{ ok: true; tabId: string; url: string }> {
    const page = await this.context.newPage();
    // registerPage is idempotent — installPopupHandler's 'page' listener can
    // race this same newPage() call and register the tab first.
    const tabId = this.registerPage(page);
    this.activeTabId = tabId;
    if (url !== undefined) {
      await this.navigate(url);
    }
    return { ok: true, tabId, url: this.active().page.url() };
  }

  async listTabs(): Promise<{ tabId: string; url: string; title: string; active: boolean }[]> {
    return Promise.all(
      [...this.pages.entries()].map(async ([tabId, entry]) => ({
        tabId,
        url: entry.page.url(),
        title: await entry.page.title().catch(() => ""),
        active: tabId === this.activeTabId,
      }))
    );
  }

  switchTab(tabId: string): { ok: true; tabId: string } {
    this.requireTab(tabId);
    this.activeTabId = tabId;
    return { ok: true, tabId };
  }

  async closeTab(tabId: string): Promise<{ ok: true }> {
    const entry = this.requireTab(tabId);
    if (this.pages.size <= 1) {
      throw new Error("Cannot close the last remaining tab");
    }
    this.pages.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.pages.keys().next().value as string;
    }
    await entry.page.close().catch(() => {});
    return { ok: true };
  }

  // -------------------------------------------------------------------
  // Accessibility snapshot + ref-driven interaction (P3). See the
  // module-level comment above UNQUERYABLE_ROLES for why this is built on
  // page.ariaSnapshot({mode:"ai"}) rather than the (removed) accessibility
  // API. Every method below that can change the page — click/type/fill/
  // hover/select/press/drag/navigation — calls invalidateSnapshot() before
  // returning; refs must come from a fresh snapshot() call after that.
  // -------------------------------------------------------------------

  private buildRefMap(entry: PageEntry, text: string): void {
    entry.refMap.clear();
    const occurrences = new Map<string, number>();
    for (const line of text.split("\n")) {
      const m = SNAPSHOT_LINE_RE.exec(line);
      if (!m) continue;
      const role = m[1];
      if (UNQUERYABLE_ROLES.has(role)) continue;
      const refMatch = REF_ATTR_RE.exec(m[3] ?? "");
      if (!refMatch) continue; // no ref assigned (e.g. a plain text run) — nothing to target
      const name = m[2] !== undefined ? unescapeSnapshotName(m[2]) : undefined;
      const key = `${role} ${name ?? ""}`;
      const nth = occurrences.get(key) ?? 0;
      occurrences.set(key, nth + 1);
      const base =
        name !== undefined
          ? entry.page.getByRole(role as any, { name, exact: true })
          : entry.page.getByRole(role as any);
      entry.refMap.set(refMatch[1], base.nth(nth));
    }
  }

  /**
   * Take a fresh accessibility snapshot of the active tab and (re)build its
   * ref -> Locator map. Refs are Playwright's own `[ref=eN]` tokens (see the
   * module comment above) — this doesn't mint its own counter, it re-derives
   * a Locator for each token found in the returned text, which is handed
   * back to the caller unmodified.
   */
  async snapshot(): Promise<string> {
    const entry = this.active();
    const text = await entry.page.ariaSnapshot({ mode: "ai" });
    this.buildRefMap(entry, text);
    entry.snapshotStale = false;
    return text;
  }

  /** Resolve a ref from the most recent snapshot() call (on the active tab)
   * into a Locator. Throws if no snapshot has been taken since the last
   * mutation (stale) or the ref never existed (typo, or a structural role
   * skipped by buildRefMap — see UNQUERYABLE_ROLES). */
  resolveRef(ref: string): Locator {
    const entry = this.active();
    if (entry.snapshotStale) {
      throw new Error("Snapshot is stale — call `snapshot` again before using refs");
    }
    const loc = entry.refMap.get(ref);
    if (!loc) {
      throw new Error(`Unknown ref: ${ref} — snapshot may be stale, call snapshot again`);
    }
    return loc;
  }

  /** Called after any action that may have changed the accessible tree.
   * Defaults to the active tab; attachListeners/recreatePage pass an
   * explicit entry since the page that navigated/reset isn't always it. */
  private invalidateSnapshot(entry: PageEntry = this.active()): void {
    entry.snapshotStale = true;
    entry.refMap.clear();
  }

  async clickRef(ref: string, timeoutMs: number) {
    const locator = this.resolveRef(ref);
    await locator.waitFor({ state: "visible", timeout: timeoutMs });
    await locator.click({ timeout: timeoutMs });
    this.invalidateSnapshot();
    return { ok: true };
  }

  /** `ref` omitted types at whatever element currently has focus. */
  async typeText(
    ref: string | undefined,
    text: string,
    opts: { clear?: boolean; pressEnter?: boolean },
    timeoutMs: number
  ) {
    if (ref !== undefined) {
      const locator = this.resolveRef(ref);
      await locator.waitFor({ state: "visible", timeout: timeoutMs });
      if (opts.clear) await locator.fill("", { timeout: timeoutMs });
      await locator.pressSequentially(text, { timeout: timeoutMs });
    } else {
      const page = this.active().page;
      if (opts.clear) {
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.press("Backspace");
      }
      await page.keyboard.type(text);
    }
    if (opts.pressEnter) await this.active().page.keyboard.press("Enter");
    this.invalidateSnapshot();
    return { ok: true };
  }

  async fillRef(ref: string, value: string, timeoutMs: number) {
    const locator = this.resolveRef(ref);
    await locator.waitFor({ state: "visible", timeout: timeoutMs });
    await locator.fill(value, { timeout: timeoutMs });
    this.invalidateSnapshot();
    return { ok: true };
  }

  async hoverRef(ref: string, timeoutMs: number) {
    const locator = this.resolveRef(ref);
    await locator.waitFor({ state: "visible", timeout: timeoutMs });
    await locator.hover({ timeout: timeoutMs });
    this.invalidateSnapshot();
    return { ok: true };
  }

  async selectOption(ref: string, values: string[], timeoutMs: number) {
    const locator = this.resolveRef(ref);
    await locator.waitFor({ state: "visible", timeout: timeoutMs });
    const selected = await locator.selectOption(values, { timeout: timeoutMs });
    this.invalidateSnapshot();
    return { ok: true, selected };
  }

  async pressKey(key: string) {
    await this.active().page.keyboard.press(key);
    this.invalidateSnapshot();
    return { ok: true };
  }

  async dragRef(fromRef: string, toRef: string, timeoutMs: number) {
    const from = this.resolveRef(fromRef);
    const to = this.resolveRef(toRef);
    await from.dragTo(to, { timeout: timeoutMs });
    this.invalidateSnapshot();
    return { ok: true };
  }

  async waitForRef(ref: string, state: "attached" | "visible" | "hidden" | "detached", timeoutMs: number) {
    await this.resolveRef(ref).waitFor({ state, timeout: timeoutMs });
    return { ok: true };
  }

  async waitForText(text: string, timeoutMs: number) {
    await this.active().page.getByText(text).first().waitFor({ state: "visible", timeout: timeoutMs });
    return { ok: true };
  }

  async waitForLoadState(state: WaitUntil, timeoutMs: number) {
    await this.active().page.waitForLoadState(state, { timeout: timeoutMs });
    return { ok: true };
  }

  async back() {
    const resp = await this.active().page.goBack({ timeout: config.navTimeoutMs });
    this.invalidateSnapshot();
    return { ok: true, url: this.active().page.url(), status: resp?.status() ?? null };
  }

  async forward() {
    const resp = await this.active().page.goForward({ timeout: config.navTimeoutMs });
    this.invalidateSnapshot();
    return { ok: true, url: this.active().page.url(), status: resp?.status() ?? null };
  }

  async reload() {
    const resp = await this.active().page.reload({ timeout: config.navTimeoutMs });
    this.invalidateSnapshot();
    return { ok: true, url: this.active().page.url(), status: resp?.status() ?? null };
  }

  async getHtml(): Promise<string> {
    const html = await this.active().page.content();
    return truncateText(html, config.maxResponseBytes);
  }

  /** Whitespace-normalized innerText — whole page (`<body>`) or a single ref. */
  async extractText(ref?: string): Promise<string> {
    const raw =
      ref !== undefined ? await this.resolveRef(ref).innerText() : await this.active().page.locator("body").innerText();
    return truncateText(normalizeWhitespace(raw), config.maxResponseBytes);
  }

  /** Markdown conversion (via turndown) of a ref's innerHTML, or the whole page. */
  async extractMarkdown(ref?: string): Promise<string> {
    const html = ref !== undefined ? await this.resolveRef(ref).innerHTML() : await this.active().page.content();
    const md = new TurndownService().turndown(html);
    return truncateText(md, config.maxResponseBytes);
  }

  /** Console/pageerror events with id > `since` (default: everything
   * buffered), for a tab (default: the active tab). */
  async consoleLog(since = 0, tabId?: string): Promise<ConsoleEvent[]> {
    const entry = tabId !== undefined ? this.requireTab(tabId) : this.active();
    return entry.consoleEvents.filter((e) => e.id > since);
  }

  async evaluate(script: string): Promise<unknown> {
    const ms = config.evalTimeoutMs;
    const tabId = this.activeTabId;
    const run = this.active().page.evaluate(script).then(
      (value) => ({ timedOut: false as const, value }),
      (error) => {
        throw error;
      }
    );
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), ms);
    });
    try {
      const result = await Promise.race([run, timeout]);
      if (result.timedOut) {
        run.catch(() => {}); // the wedged evaluate call may settle later; ignore it
        await this.recreatePage(tabId);
        throw new Error(`evaluate timed out after ${ms}ms; page was reset`);
      }
      return result.value;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Screenshot the active tab, or a single element when `ref` is given
   * (fullPage/clip don't apply to an element screenshot and are ignored
   * then). Zero-arg call preserves the pre-P4 behavior: full viewport PNG. */
  async screenshot(
    opts: {
      ref?: string;
      fullPage?: boolean;
      clip?: { x: number; y: number; width: number; height: number };
      format?: "png" | "jpeg";
      quality?: number;
    } = {}
  ): Promise<{ data: string; mimeType: string }> {
    const type = opts.format ?? "png";
    const quality = type === "jpeg" ? opts.quality : undefined;
    const buf =
      opts.ref !== undefined
        ? await this.resolveRef(opts.ref).screenshot({ type, quality })
        : await this.active().page.screenshot({ type, quality, fullPage: opts.fullPage, clip: opts.clip });
    return { data: buf.toString("base64"), mimeType: type === "jpeg" ? "image/jpeg" : "image/png" };
  }

  getTraffic(tabId?: string): TrafficEntry[] {
    const entry = tabId !== undefined ? this.requireTab(tabId) : this.active();
    return entry.traffic;
  }

  clearTraffic(): void {
    this.active().traffic = [];
  }

  async analyzeTraffic(url: string, waitUntil: WaitUntil = "networkidle", settleMs = 1500) {
    await assertUrlAllowed(url);
    // TODO: SSRF_PIN_IP=true not wired here either — see navigate()'s TODO
    // above for why.
    this.clearTraffic();
    const resp = await this.gotoGuarded(url, waitUntil);
    const entry = this.active();
    await entry.page.waitForTimeout(settleMs);
    return {
      finalUrl: entry.page.url(),
      documentStatus: resp?.status() ?? null,
      summary: summarize(entry.traffic),
      requests: entry.traffic,
    };
  }

  async setCookies(cookies: CookieInput[]) {
    await this.context.addCookies(
      cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || "/" }))
    );
    return { ok: true, count: cookies.length };
  }

  async getCookies() {
    return this.context.cookies();
  }

  // -------------------------------------------------------------------
  // storage_state (P4): save/load cookies (+ report a localStorage origin
  // count — see loadState) across sessions. Gated behind ALLOW_COOKIES in
  // server.ts, same lethal-trifecta risk as set_cookies/get_cookies.
  // -------------------------------------------------------------------

  async saveState(): Promise<string> {
    return JSON.stringify(await this.context.storageState());
  }

  async loadState(json: string): Promise<{ ok: true; cookies: number; origins: number }> {
    const state = JSON.parse(json) as StorageState;
    await this.context.addCookies(state.cookies ?? []);
    // ponytail: localStorage restore deferred. Playwright only seeds
    // origins[].localStorage from a `storageState` value passed to
    // browser.newContext()/newPage() at *creation* time — there's no public
    // API to inject it into an already-open context afterwards. A full
    // restore would mean tearing down this session's context and building a
    // new one with `storageState: state`, which is a bigger change than
    // "load state into the current session". Cookies (the common case for
    // session login) are restored; localStorage-backed auth is not —
    // upgrade path is a dedicated "restore into a fresh session" flow if
    // that's ever needed.
    return { ok: true, cookies: state.cookies?.length ?? 0, origins: state.origins?.length ?? 0 };
  }

  // -------------------------------------------------------------------
  // Downloads / uploads (P4).
  // -------------------------------------------------------------------

  /** The most recently downloaded file in a tab (default: active), as
   * base64. Rejects — without reading the file into memory — if it's bigger
   * than MAX_DOWNLOAD_BYTES. */
  async downloadFile(
    tabId?: string
  ): Promise<{ filename: string; sizeBytes: number; contentBase64: string } | { error: string; sizeBytes: number }> {
    const entry = tabId !== undefined ? this.requireTab(tabId) : this.active();
    const record = entry.downloads.at(-1);
    if (!record) {
      throw new Error("No downloads recorded for this tab");
    }
    if (record.sizeBytes > config.maxDownloadBytes) {
      return {
        error: `Download exceeds MAX_DOWNLOAD_BYTES (${config.maxDownloadBytes} bytes)`,
        sizeBytes: record.sizeBytes,
      };
    }
    const buf = await fsp.readFile(record.path);
    metrics.downloadBytes.inc({}, buf.length);
    return { filename: record.filename, sizeBytes: record.sizeBytes, contentBase64: buf.toString("base64") };
  }

  /** Upload one or more in-memory files into a `<input type=file>`
   * identified by a ref on the active tab. */
  async upload(opts: {
    ref: string;
    files: { name: string; contentBase64: string; mimeType?: string }[];
  }): Promise<{ ok: true; count: number; totalBytes: number }> {
    const buffers = opts.files.map((f) => ({
      name: f.name,
      mimeType: f.mimeType ?? "application/octet-stream",
      buffer: Buffer.from(f.contentBase64, "base64"),
    }));
    const totalBytes = buffers.reduce((sum, b) => sum + b.buffer.length, 0);
    if (totalBytes > config.maxUploadTotalBytes) {
      throw new Error(
        `Upload exceeds MAX_UPLOAD_TOTAL_BYTES (${config.maxUploadTotalBytes} bytes): ${totalBytes} bytes`
      );
    }
    await this.resolveRef(opts.ref).setInputFiles(buffers);
    this.invalidateSnapshot();
    return { ok: true, count: opts.files.length, totalBytes };
  }

  /** Render the active tab to a PDF. Chromium-only (page.pdf() throws on
   * other engines); the stealth backend may also refuse depending on how it
   * patches Chromium's print pipeline. */
  async pdf(opts: { format?: string; landscape?: boolean } = {}): Promise<{
    format: string;
    sizeBytes: number;
    contentBase64: string;
  }> {
    const format = opts.format ?? "Letter";
    const buf = await this.active().page.pdf({ format, landscape: opts.landscape ?? false });
    return { format, sizeBytes: buf.length, contentBase64: buf.toString("base64") };
  }

  async close(): Promise<void> {
    for (const entry of this.pages.values()) this.invalidateSnapshot(entry);
    await this.context.close().catch(() => {});
    await fsp.rm(this.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export type Session = BrowserSession;

export function summarize(entries: TrafficEntry[]): TrafficSummary {
  const byResourceType: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const domains = new Set<string>();
  let totalBytes = 0;
  let unknownSizeCount = 0;
  const failures: { url: string; failure: string }[] = [];

  for (const e of entries) {
    byResourceType[e.resourceType] = (byResourceType[e.resourceType] ?? 0) + 1;
    if (e.status) byStatus[String(e.status)] = (byStatus[String(e.status)] ?? 0) + 1;
    if (e.sizeBytes !== undefined) totalBytes += e.sizeBytes;
    else if (e.status !== undefined) unknownSizeCount++;
    if (e.failure) failures.push({ url: e.url, failure: e.failure });
    try {
      domains.add(new URL(e.url).hostname);
    } catch {
      /* skip non-http urls (data:, blob:) */
    }
  }

  return {
    totalRequests: entries.length,
    byResourceType,
    byStatus,
    totalBytes,
    // true means totalBytes is a floor, not exact — some responses' size
    // couldn't be determined (finding 6: don't silently report a wrong total).
    totalBytesIsPartial: unknownSizeCount > 0,
    domains: [...domains].sort(),
    failures,
  };
}

// ---------------------------------------------------------------------------
// Per-session registry (finding 1, 9)
// ---------------------------------------------------------------------------

const sessions = new Map<string, BrowserSession>();
const pendingCreation = new Map<string, Promise<BrowserSession>>();

async function createSession(sessionId: string): Promise<BrowserSession> {
  const browser = await getBrowser();
  const context = await browser.newContext();
  const page = context.pages()[0] ?? (await context.newPage());
  const session = new BrowserSession(sessionId, context, page);
  sessions.set(sessionId, session);
  return session;
}

export async function getSession(sessionId: string): Promise<Session> {
  const existing = sessions.get(sessionId);
  // Reconnect on demand: if the shared browser dropped since this session's
  // context was created, that context is dead too. Drop it and fall through
  // to create a fresh one against the (about to be reconnected) browser.
  if (existing && isBrowserConnected()) return existing;
  if (existing) {
    sessions.delete(sessionId);
    await existing.close();
  }
  // Promise mutex so two concurrent tool calls for the same session id
  // can't race and open two contexts.
  let pending = pendingCreation.get(sessionId);
  if (!pending) {
    pending = createSession(sessionId).finally(() => pendingCreation.delete(sessionId));
    pendingCreation.set(sessionId, pending);
  }
  return pending;
}

export async function closeSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;
  sessions.delete(sessionId);
  await session.close();
}

export async function shutdown(): Promise<void> {
  for (const session of sessions.values()) {
    await session.close();
  }
  sessions.clear();
  await sharedBrowser?.close().catch(() => {});
  sharedBrowser = undefined;
}
