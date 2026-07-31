import { chromium, Browser, BrowserContext, Page, Request, Response } from "playwright-core";
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { config } from "./config";

export type WaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface CookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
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
  // ponytail: slicing a UTF-8 buffer at an arbitrary byte offset can chop the
  // last multi-byte character; acceptable for a truncated-preview string.
  const head = buf.subarray(0, maxBytes).toString("utf8");
  return `${head}\n[...TRUNCATED: showing ${maxBytes} of ${buf.length} bytes...]`;
}

/**
 * Push onto a ring buffer capped at `cap` entries, dropping the oldest.
 * ponytail: push+shift is O(n) once full, fine at the ~1000-entry scale this
 * runs at (MAX_TRAFFIC_ENTRIES); swap for a circular index if that changes.
 */
export function pushBounded<T>(buf: T[], item: T, cap: number): void {
  buf.push(item);
  if (buf.length > cap) buf.shift();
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
  if (reason) throw new Error(reason);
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

class BrowserSession {
  readonly id: string;
  readonly context: BrowserContext;
  page: Page;
  traffic: TrafficEntry[] = [];
  private counter = 0;
  private byRequest = new WeakMap<Request, TrafficEntry>();
  /** Set by installSsrfGuard just before route.abort(), read by gotoGuarded
   * to turn Chrome's generic ERR_BLOCKED_BY_CLIENT into a clear error. */
  private lastBlockedNavigation: { url: string; reason: string } | undefined;

  constructor(id: string, context: BrowserContext, page: Page) {
    this.id = id;
    this.context = context;
    this.page = page;
    this.installSsrfGuard();
    this.attachListeners(page);
  }

  /**
   * Installed on the *context*, not the page: context.route() applies to
   * every current and future page in it, so this survives recreatePage()
   * (the timeout-recovery path in evaluate()) without needing to be
   * reinstalled. Defense in depth against redirects — assertUrlAllowed only
   * ever sees the URL the caller passed in, but Chrome follows redirects on
   * its own, so this reruns the same check on every navigation Chrome
   * actually makes, including hops assertUrlAllowed never saw.
   */
  private installSsrfGuard(): void {
    if (config.allowPrivateIps) return; // guard fully disabled, same as assertUrlAllowed's early return
    this.context.route("**/*", async (route) => {
      const request = route.request();
      // ponytail: only navigation requests are re-checked, not every
      // subresource — a redirect can only retarget the navigation itself,
      // and re-running a DNS lookup for every image/script/xhr on a page
      // that already passed the navigation check would add real latency
      // for no additional coverage.
      if (!request.isNavigationRequest()) {
        await route.continue();
        return;
      }
      const reason = await checkUrlAllowed(request.url());
      if (reason) {
        this.lastBlockedNavigation = { url: request.url(), reason };
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    });
  }

  // Indirection so TS doesn't narrow the read via same-function control-flow
  // analysis from the `= undefined` a few lines up in gotoGuarded — the
  // route handler can reassign this field asynchronously, mid-`await`,
  // which that analysis can't see.
  private takeLastBlockedNavigation(): { url: string; reason: string } | undefined {
    const blocked = this.lastBlockedNavigation;
    this.lastBlockedNavigation = undefined;
    return blocked;
  }

  /** page.goto wrapped so a route.abort() from installSsrfGuard surfaces as
   * a readable error instead of Playwright's generic net::ERR_BLOCKED_BY_CLIENT. */
  private async gotoGuarded(url: string, waitUntil: WaitUntil) {
    this.lastBlockedNavigation = undefined;
    try {
      return await this.page.goto(url, { waitUntil, timeout: config.navTimeoutMs });
    } catch (err) {
      const blocked = this.takeLastBlockedNavigation();
      if (blocked) {
        throw new Error(`Navigation blocked: ${blocked.reason} (at ${blocked.url})`);
      }
      throw err;
    }
  }

  private pushTraffic(entry: TrafficEntry) {
    pushBounded(this.traffic, entry, config.maxTrafficEntries);
  }

  private attachListeners(p: Page) {
    p.on("request", (request) => {
      const rawPostData = request.postData() ?? undefined;
      const entry: TrafficEntry = {
        id: ++this.counter,
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        requestHeaders: request.headers(),
        postData:
          rawPostData !== undefined ? truncateText(rawPostData, config.maxPostBodyBytes) : undefined,
        startedAt: Date.now(),
      };
      this.byRequest.set(request, entry);
      this.pushTraffic(entry);
    });

    p.on("response", async (response) => {
      const entry = this.byRequest.get(response.request());
      if (!entry) return;
      entry.status = response.status();
      entry.statusText = response.statusText();
      try {
        entry.responseHeaders = await response.allHeaders();
        entry.mimeType = entry.responseHeaders["content-type"];
        entry.sizeBytes = await measureResponseSize(response, entry.responseHeaders);
      } catch {
        /* response can be gone after a redirect/navigation */
      }
    });

    p.on("requestfinished", (request) => {
      const entry = this.byRequest.get(request);
      if (!entry) return;
      const t = request.timing();
      if (t && t.responseEnd >= 0) entry.timingMs = Math.round(t.responseEnd);
      entry.finishedAt = Date.now();
    });

    p.on("requestfailed", (request) => {
      const entry = this.byRequest.get(request);
      if (!entry) return;
      entry.failure = request.failure()?.errorText ?? "unknown";
      entry.finishedAt = Date.now();
    });
  }

  /** Close a wedged page and open a fresh one in the same context (cookies survive). */
  private async recreatePage(): Promise<void> {
    const old = this.page;
    this.page = await this.context.newPage();
    this.attachListeners(this.page);
    await old.close().catch(() => {});
  }

  async navigate(url: string, waitUntil: WaitUntil = "domcontentloaded") {
    await assertUrlAllowed(url);
    const resp = await this.gotoGuarded(url, waitUntil);
    return { ok: true, url: this.page.url(), status: resp?.status() ?? null };
  }

  async click(selector: string, timeoutMs: number) {
    await this.page.waitForSelector(selector, { timeout: timeoutMs, state: "visible" });
    await this.page.click(selector, { timeout: timeoutMs });
    return { ok: true };
  }

  async waitForSelector(selector: string, timeoutMs: number) {
    await this.page.waitForSelector(selector, { timeout: timeoutMs });
    return { ok: true };
  }

  async getHtml(): Promise<string> {
    const html = await this.page.content();
    return truncateText(html, config.maxResponseBytes);
  }

  async evaluate(script: string): Promise<unknown> {
    const ms = config.evalTimeoutMs;
    const run = this.page.evaluate(script).then(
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
        await this.recreatePage();
        throw new Error(`evaluate timed out after ${ms}ms; page was reset`);
      }
      return result.value;
    } finally {
      clearTimeout(timer);
    }
  }

  async screenshot(): Promise<string> {
    const buf = await this.page.screenshot({ type: "png" });
    return buf.toString("base64");
  }

  getTraffic(): TrafficEntry[] {
    return this.traffic;
  }

  clearTraffic(): void {
    this.traffic = [];
  }

  async analyzeTraffic(url: string, waitUntil: WaitUntil = "networkidle", settleMs = 1500) {
    await assertUrlAllowed(url);
    this.clearTraffic();
    const resp = await this.gotoGuarded(url, waitUntil);
    await this.page.waitForTimeout(settleMs);
    return {
      finalUrl: this.page.url(),
      documentStatus: resp?.status() ?? null,
      summary: summarize(this.traffic),
      requests: this.traffic,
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

  async close(): Promise<void> {
    await this.context.close().catch(() => {});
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
