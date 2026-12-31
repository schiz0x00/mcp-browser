import {
  chromium,
  Browser,
  BrowserContext,
  CDPSession,
  Dialog,
  Locator,
  Page,
  Request,
  Response,
  Route,
} from "playwright-core";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import TurndownService from "turndown";
import { config } from "./config";
import { logger } from "./logger";
import { isCredentialParamName, redact, redactUrlsInText } from "./redact";
import { shapeWebSocketResult, WebSocketLog, type WebSocketResult } from "./websocket-log";
import * as metrics from "./metrics";
import {
  buildHar,
  cloneEmulation,
  DEFAULT_NETWORK_CONDITIONS,
  effectiveDialogPolicy,
  hasEmulationPatch,
  hasNetworkPatch,
  isAtBottom,
  isDefaultNetworkConditions,
  isHttpToken,
  isResponseMatch,
  globToRegexPattern,
  isValidTimezoneId,
  MAX_REQUEST_RULES,
  mergeEmulation,
  parseStorageStateJson,
  parseUrlPattern,
  renderCsv,
  renderMarkdown,
  requestRuleApplies,
  resolveNetworkConditions,
  sanitizeDialogPolicy,
  scrollMode,
  shapeMetadata,
  shapeQueriedElement,
  shapeStorageEntries,
  shapeTable,
  storageOriginForUrl,
  toCdpNetworkConditions,
  truncateChars,
  validateRequestRule,
  validateRuleHeaders,
  type DialogAction,
  type DialogPolicy,
  type EmulationPatch,
  type EmulationState,
  type NetworkConditionsPatch,
  type NetworkConditionsState,
  type PageMetadata,
  type QueriedElementRaw,
  type RawMetadata,
  type RawTable,
  type RequestRuleInput,
  type ScrollArgs,
  type ShapedTable,
  type StoredRequestRule,
} from "./analysis";
import {
  auditPage as auditPagePure,
  buildReplayHeaders,
  diffSnapshotTexts,
  discoverApiFromTraffic,
  formatRequestExport,
  parseSetCookieHeader,
  shapePerformanceMetrics,
  splitSetCookieHeader,
  type AuditDom,
  type CookieMeta,
  type RawPerformanceMetrics,
  type RequestExportFormat,
} from "./insight";
import {
  CrawlFrontier,
  cleanCrawlError,
  compileCrawlPatterns,
  effectiveCrawlDelayMs,
  isHtmlContentType,
  MAX_CRAWL_LINKS_PER_PAGE,
  MAX_CRAWL_URL_LENGTH,
  normalizeCrawlUrl,
  parseRobots,
  robotsAllows,
  selectRobotsRules,
  type CrawlFrontierItem,
  type RobotsFile,
  type RobotsRule,
} from "./crawl";
import {
  deleteProfile as deleteProfileFromDisk,
  listProfiles as listProfilesFromDisk,
  loadProfile as loadProfileFromDisk,
  saveProfile as saveProfileToDisk,
  type ProfileStoreOptions,
} from "./profiles";
import { SessionLogStore, type SessionLogEntry, type SessionLogQuery } from "./session-log";
import { VERSION } from "./version";

export type WaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface CookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

/** One `console.*` call or uncaught page error, for the console_log tool. */
export interface ConsoleEvent {
  id: number;
  type: string;
  text: string;
  ts: number;
}

/**
 * One JavaScript dialog a tab showed, for the get_dialogs tool.
 * `defaultValue` is present only for a prompt that offered one;
 * `promptText` is present for an accepted prompt, holding the text
 * actually entered — the policy's supplied text, or the dialog's own
 * default when the policy supplied none.
 */
export interface DialogRecord {
  id: number;
  type: string;
  message: string;
  defaultValue?: string;
  action: DialogAction;
  promptText?: string;
  ts: number;
}

export interface TrafficEntry {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  /** True when `postData` was cut down to MAX_POST_BODY_BYTES at capture
   * time and therefore does not hold the whole body. Always present, so
   * readers can tell "known complete" from "maybe truncated" without
   * comparing lengths. `replay_request` refuses a truncated captured
   * body for exactly this reason. */
  postBodyTruncated: boolean;
  /** True when `url` was cut down to MAX_URL_BYTES at capture (with the
   * truncation marker as part of the stored string). `replay_request`
   * refuses such a URL without an explicit `url` override, exactly as it
   * refuses a truncated body. Always present, like postBodyTruncated. */
  urlTruncated: boolean;
  /** Wire (encoded) size from content-length, when known separately. */
  encodedSizeBytes?: number;
  /** Decoded size from a body read at capture, when one happened. */
  decodedSizeBytes?: number;
  /** Whether this request was for the page's main frame (undefined when
   * the frame was unavailable). audit_page uses it to pick the document
   * entry whose headers describe the main page, not an iframe's. */
  isMainFrame?: boolean;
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

/** What the fixed in-page replay function returns: either the fetched
 * response (body already read under a byte budget inside the page) or a
 * structured failure, so Node can explain page-context limits in its own
 * words instead of surfacing Playwright's evaluate error wrapping. */
type ReplayFetchResult =
  | {
      ok: true;
      status: number;
      statusText: string;
      headers: Record<string, string>;
      mimeType: string | null;
      finalUrl: string;
      sizeBytes: number;
      durationMs: number;
      textBody?: string;
      bodyTruncated?: boolean;
      bodyNote?: string;
    }
  | { ok: false; errorName: string; message: string };

/** One page of a `crawl` result. `content` is present for text/markdown
 * extracts, `metadata` for a metadata extract, and `error` when the page
 * could not be loaded (the crawl itself continues past it). `links` counts
 * the normalized links found on the page, before any filtering. */
export interface CrawlPageRecord {
  url: string;
  finalUrl: string;
  depth: number;
  status: number | null;
  title: string;
  contentType: string | null;
  links: number;
  content?: string;
  metadata?: PageMetadata;
  error?: string;
}

export interface CrawlInput {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  sameOrigin?: boolean;
  include?: string[];
  exclude?: string[];
  extract?: "none" | "text" | "markdown" | "metadata";
  maxCharsPerPage?: number;
  respectRobots?: boolean;
  waitUntil?: WaitUntil;
  delayMs?: number;
  timeBudgetMs?: number;
}

export type CrawlStoppedBy = "done" | "maxPages" | "timeBudget" | "responseSize";

export interface CrawlResult {
  startUrl: string;
  pages: CrawlPageRecord[];
  crawled: number;
  skipped: { robots: number; filtered: number; duplicate: number; offsite: number; nonHtml: number; limit: number };
  stoppedBy: CrawlStoppedBy;
  robots: { fetched: number; rulesApplied: boolean };
  durationMs: number;
}

/** Per-call crawl hooks supplied by the tool layer: an abort signal (the
 * client went away) and a progress callback (only when the caller sent a
 * progressToken; absent through run_steps). */
export interface CrawlHooks {
  signal?: AbortSignal;
  onProgress?: (progress: number, total: number, message?: string) => void | Promise<void>;
}

/** One `replay_request` call after tool-layer defaults are applied. */
export interface ReplayRequestInput {
  id: number;
  tabId?: string;
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  removeHeaders?: string[];
  body?: string;
  timeoutMs: number;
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

// Caps on single fields that a page fully controls and that are stored per
// buffered entry: a data: URL or a console.log of a huge string would
// otherwise let one page pin megabytes per entry.
const MAX_URL_BYTES = 4096;
// The summary rides along with every traffic payload, so it has to stay
// small no matter how many requests a page makes (or makes fail).
const MAX_SUMMARY_FAILURES = 50;
const MAX_SUMMARY_DOMAINS = 200;
const MAX_FILENAME_BYTES = 200;
// How long a subresource host's "allowed" verdict is reused before the
// guard resolves the name again.
const HOST_VERDICT_TTL_MS = 5000;
const MAX_CACHED_HOSTS = 500;
// Page-controlled strings echoed back in small JSON results.
const MAX_TITLE_BYTES = 1024;
const MAX_CONSOLE_TEXT_BYTES = 8192;
// Dialogs a page can raise on a timer must not grow get_dialogs without
// bound; the log keeps the newest few hundred, oldest dropped.
const MAX_DIALOG_EVENTS = 500;
// The viewport a context created without one starts with (Playwright's
// default) — what an emulation reset restores.
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

// ---------------------------------------------------------------------------
// Truncation helpers
// ---------------------------------------------------------------------------

// Room kept for the truncation marker, so a truncated result still fits
// the cap it was truncated to.
const TRUNCATION_MARKER_BYTES = 64;

/**
 * Truncate `text` so the result, including a visible marker, is at most
 * `maxBytes` UTF-8 bytes. (For a cap smaller than the marker itself, the
 * result is just the marker.)
 */
export function truncateText(text: string, maxBytes: number): string {
  // A string of n UTF-16 code units is at most 3n UTF-8 bytes: skip the
  // encode entirely for the common, clearly-small case.
  if (text.length * 3 <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  // Walk back from the cut to the nearest character boundary: a
  // continuation byte (10xxxxxx) at the cut means we're mid-character.
  let cut = Math.max(0, maxBytes - TRUNCATION_MARKER_BYTES);
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  const head = buf.subarray(0, cut).toString("utf8");
  return `${head}\n[...TRUNCATED: showing ${cut} of ${buf.length} bytes...]`;
}

/**
 * Push onto a buffer capped at `cap` entries, dropping the oldest.
 * Kept as push+shift by design — consumers iterate the buffer as an
 * insertion-ordered array, and at the default caps the O(n) shift is
 * negligible.
 */
export function pushBounded<T>(buf: T[], item: T, cap: number): void {
  buf.push(item);
  if (buf.length > cap) buf.shift();
}

/** Reduce a browser-suggested download name to a single safe path segment.
 * Exported for tests. */
export function safeFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  const UNSAFE = /[\u0000-\u001f\u007f/\\]/g;
  const cleaned = name.replace(UNSAFE, "_").replace(/^\.+/, "_");
  // Filesystems limit a name to 255 *bytes*; cut on a character boundary.
  const buf = Buffer.from(cleaned, "utf8");
  let cut = Math.min(buf.length, MAX_FILENAME_BYTES);
  while (cut > 0 && cut < buf.length && (buf[cut] & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString("utf8") || "download";
}

const COOKIE_HEADERS = new Set(["cookie", "set-cookie"]);
const COOKIE_REDACTED = "[REDACTED: set ALLOW_COOKIES=true to capture]";

/**
 * Cookie headers in captured traffic are the same secret the cookie tools
 * expose, so they follow the same gate: without ALLOW_COOKIES they are
 * never stored. Exported for tests.
 */
export function scrubCookieHeaders(
  headers: Record<string, string>,
  allowCookies: boolean = config.allowCookies
): Record<string, string> {
  if (allowCookies) return headers;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = COOKIE_HEADERS.has(name.toLowerCase()) ? COOKIE_REDACTED : value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

const BLOCKED_IPS = new BlockList();
// IPv4: this-network, private, CGNAT, loopback, link-local, IETF/protocol,
// documentation (TEST-NET-*), 6to4 relay, benchmarking, multicast, reserved.
// net.BlockList also matches these against the embedded v4 address of any
// IPv4-mapped IPv6 address (::ffff:a.b.c.d) automatically. Exported so
// the boundary test iterates the ACTUAL ranges instead of trusting its own
// transcription; the fuzz generator below that test deliberately keeps an
// independent hand-written copy as its oracle.
export const BLOCKED_IPV4_RANGES = [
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
] as const satisfies readonly (readonly [string, number])[];
for (const [addr, prefix] of BLOCKED_IPV4_RANGES) {
  BLOCKED_IPS.addSubnet(addr, prefix, "ipv4");
}
// IPv6: unspecified/loopback/IPv4-compatible (::/96), local-use NAT64,
// discard-only, Teredo, documentation, unique-local, site-local (deprecated), link-local,
// multicast, the non-global ORCHID ranges and SRv6 SIDs. (IPv4-translated
// ::ffff:0:0/96 is judged by its embedded IPv4 in isBlockedAddress —
// BlockList would convert that mapped-form subnet to an IPv4 /0.)
export const BLOCKED_IPV6_RANGES = [
  ["::", 96],
  ["64:ff9b:1::", 48], // local-use NAT64: only meaningful inside one site
  ["100::", 64],
  ["2001::", 32],
  ["2001:2::", 48], // benchmarking (2001:2::/48, non-global)
  ["2001:10::", 28], // ORCHID (deprecated, 2001:10::/28, non-global)
  ["2001:20::", 28], // ORCHIDv2 (2001:20::/28, non-global)
  ["2001:db8::", 32],
  ["3fff::", 20], // documentation (RFC 9637)
  ["5f00::", 16], // SRv6 segment identifiers (5f00::/16, non-global)
  ["fc00::", 7],
  ["fec0::", 10],
  ["fe80::", 10],
  ["ff00::", 8],
] as const satisfies readonly (readonly [string, number])[];
for (const [addr, prefix] of BLOCKED_IPV6_RANGES) {
  BLOCKED_IPS.addSubnet(addr, prefix, "ipv6");
}

// IPv6 transition prefixes that carry an IPv4 address inside them. They are
// legitimate on IPv6-only networks (DNS64 synthesizes NAT64 addresses for
// every IPv4-only site), so they can't be blocked wholesale — instead the
// embedded IPv4 address is extracted and checked on its own.
const NAT64 = new BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");
const SIX_TO_FOUR = new BlockList();
SIX_TO_FOUR.addSubnet("2002::", 16, "ipv6");

/** Expand an IPv6 literal (with optional dotted-quad tail) into 8 hextets. */
function ipv6Hextets(address: string): number[] | undefined {
  let text = address;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return undefined;
  const parts = [...head, ...new Array<string>(fill).fill("0"), ...tail].map((h) => parseInt(h, 16));
  return parts.length === 8 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? parts : undefined;
}

/** Exported for tests: is this resolved address one the browser must never
 * be pointed at? Unparseable input is treated as blocked. */
export function isBlockedAddress(rawAddress: string, family: number): boolean {
  const address = rawAddress.split("%")[0]; // drop any IPv6 zone id
  if (isIP(address) !== (family === 6 ? 6 : 4)) return true;
  try {
    if (family !== 6) return BLOCKED_IPS.check(address, "ipv4");
    if (BLOCKED_IPS.check(address, "ipv6")) return true;
    const nat64 = NAT64.check(address, "ipv6");
    const sixToFour = SIX_TO_FOUR.check(address, "ipv6");
    const h = ipv6Hextets(address);
    // IPv4-translated ::ffff:0:0/96 (SIIT): judged by its embedded IPv4
    // like NAT64. (It cannot live in BLOCKED_IPS: net.BlockList converts
    // the mapped-form subnet to an IPv4 /0 and blocks every address.)
    const translated =
      h !== undefined && h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
    if (!nat64 && !sixToFour && !translated) return false;
    if (!h) return true;
    // Well-known-prefix NAT64 (/96) and IPv4-translated keep the IPv4
    // address in the last 32 bits; 6to4 right after the 2002: prefix.
    const [hi, lo] = nat64 || translated ? [h[6], h[7]] : [h[1], h[2]];
    return BLOCKED_IPS.check(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`, "ipv4");
  } catch {
    return true;
  }
}

/** Pure suffix-match check, exported for tests. Empty allowlist = allow all.
 * Both sides are normalized here (case, IPv6 brackets, and ALL surrounding
 * dots — config.ts pre-normalizes URL_ALLOWLIST the same way, so a direct
 * ".example.com" entry also matches). */
export function hostAllowedBySuffix(host: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  // "example.com." is the same host as "example.com". WHATWG URL keeps
  // brackets around IPv6 literals in `.hostname` ("[::1]"), so strip them
  // from both sides before comparing — a configured "::1" must match.
  const normalize = (value: string): string => {
    const bare = value.toLowerCase().trim();
    const unbracketed = bare.startsWith("[") && bare.endsWith("]") ? bare.slice(1, -1) : bare;
    return unbracketed.replace(/^\.+|\.+$/g, "");
  };
  const lower = normalize(host);
  return allowlist.some((suffix) => {
    const normalizedSuffix = normalize(suffix);
    return lower === normalizedSuffix || lower.endsWith(`.${normalizedSuffix}`);
  });
}

/** Resolves a host to every address it maps to. Injectable for tests. */
export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

/** Cap on concurrent dns.lookup calls process-wide. Lookups queue on
 * libuv's shared threadpool (the same pool `fs` work uses) and cannot be
 * cancelled once queued, so a page flooding unique-host subresources
 * must fail closed fast here instead of piling unbounded getaddrinfo
 * jobs behind every other session's DNS and filesystem work. */
const MAX_DNS_LOOKUPS_IN_FLIGHT = 64;
/** Fail-closed bound on one DNS lookup: a blackholed resolver must not stall
 * guard verdicts (and every tab sharing the coalesced promise) until the OS
 * gives up. The in-flight slot is held until the underlying lookup actually
 * settles — abandoning the race must not pretend the threadpool work ended. */
const DNS_LOOKUP_TIMEOUT_MS = 5000;
/** FIFO gate for concurrent dns.lookup calls: a burst past the in-flight
 * cap QUEUES here (JS-side, consuming no threadpool) instead of failing
 * closed instantly, so the 65th distinct host on a busy page is delayed,
 * not wrongly blocked as unresolvable. Waiters time out fail-closed. A
 * released slot is handed directly to the oldest waiter. Exported for
 * tests. */
export class DnsLookupGate {
  private inFlight = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly maxInFlight: number = MAX_DNS_LOOKUPS_IN_FLIGHT,
    private readonly waitTimeoutMs: number = DNS_LOOKUP_TIMEOUT_MS,
    private readonly maxWaiters: number = 512
  ) {}

  async acquire(): Promise<void> {
    if (this.inFlight < this.maxInFlight) {
      this.inFlight++;
      return;
    }
    if (this.waiters.length >= this.maxWaiters) {
      throw new Error("too many queued DNS lookups");
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`DNS lookup queue timed out after ${this.waitTimeoutMs}ms`));
      }, this.waitTimeoutMs);
      this.waiters.push(waiter);
    });
    // Slot transferred from the releaser: inFlight is unchanged (the
    // waiter now owns the slot the releaser held).
  }

  release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) next();
    else if (this.inFlight > 0) this.inFlight--;
  }
}

const dnsGate = new DnsLookupGate();
const defaultResolver: Resolver = async (host) => {
  await dnsGate.acquire();
  const pending = lookup(host, { all: true, verbatim: true });
  pending.then(
    () => dnsGate.release(),
    () => dnsGate.release()
  );
  let timer!: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`DNS lookup timed out after ${DNS_LOOKUP_TIMEOUT_MS}ms`)),
      DNS_LOOKUP_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([pending, timedOut]);
  } finally {
    clearTimeout(timer);
  }
};

/** Coalesces guard verdicts per host for the request/WebSocket layers:
 * concurrent checks for one host share one in-flight promise, and a
 * BLOCKED verdict is cached for a short window (1s) so a page spamming
 * subresources to one private-resolving host costs one DNS lookup, not
 * one per request. Caching a block can only delay allowance of a
 * repointed host by that window — never permit a private address.
 * Exported for tests. */
export class HostVerdictCoalescer {
  private readonly inFlight = new Map<string, Promise<string | null>>();
  private readonly blocked = new Map<string, { reason: string; expiresAt: number }>();

  constructor(
    private readonly check: (rawUrl: string) => Promise<string | null>,
    private readonly blockedTtlMs: number = 1000,
    private readonly maxEntries: number = 500
  ) {}

  async checkHost(rawUrl: string, hostKey: string): Promise<string | null> {
    // A non-http(s) scheme rejection is a property of this URL, not the
    // host: never share or cache it under the host key (an ftp:// verdict
    // must not block a valid http:// request to the same host:port).
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(rawUrl)?.[1]?.toLowerCase();
    if (scheme !== "http" && scheme !== "https") return this.check(rawUrl);
    const now = Date.now();
    const hit = this.blocked.get(hostKey);
    if (hit !== undefined) {
      if (now < hit.expiresAt) return hit.reason;
      this.blocked.delete(hostKey);
    }
    let pending = this.inFlight.get(hostKey);
    if (pending === undefined) {
      pending = (async (): Promise<string | null> => {
        const reason = await this.check(rawUrl);
        // Transient resolution failures (queue timeout, resolver error)
        // are not policy blocks: caching one would fail a public host
        // closed for the TTL on nothing but bad luck.
        if (reason !== null && !reason.startsWith("DNS resolution failed")) this.storeBlocked(hostKey, reason);
        return reason;
      })();
      this.inFlight.set(hostKey, pending);
      const forget = (): void => {
        if (this.inFlight.get(hostKey) === pending) this.inFlight.delete(hostKey);
      };
      pending.then(forget, forget);
    }
    return pending;
  }

  private storeBlocked(hostKey: string, reason: string): void {
    const now = Date.now();
    this.blocked.delete(hostKey);
    if (this.blocked.size >= this.maxEntries) {
      for (const [key, entry] of this.blocked) {
        if (now >= entry.expiresAt) this.blocked.delete(key);
      }
      if (this.blocked.size >= this.maxEntries) {
        const oldest = this.blocked.keys().next().value;
        if (oldest !== undefined) this.blocked.delete(oldest);
      }
    }
    this.blocked.set(hostKey, { reason, expiresAt: now + this.blockedTtlMs });
  }
}

/** True when there is anything for the guard to enforce. */
function guardEnabled(): boolean {
  return !config.allowPrivateIps || config.urlAllowlist.length > 0;
}

/**
 * The one predicate behind every guard: `assertUrlAllowed` (the URL a tool
 * was called with) and `BrowserSession`'s request/WebSocket interception
 * (everything the browser then does on its own). Returns `null` when
 * `rawUrl` is allowed, or a human-readable reason when it isn't.
 *
 * Blocks non-http(s) schemes (file:, javascript:, data:, ...), hosts
 * outside URL_ALLOWLIST when that is configured, and — unless
 * ALLOW_PRIVATE_IPS is on — hosts resolving to loopback, private,
 * link-local, CGNAT, multicast or reserved addresses (which covers the CDP
 * control endpoint and cloud metadata services).
 */
export async function checkUrlAllowed(rawUrl: string, resolve: Resolver = defaultResolver): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return `Invalid URL: ${truncateText(rawUrl, 200)}`;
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
    addresses = await resolve(lookupHost);
  } catch {
    return `DNS resolution failed for host: ${url.hostname}`;
  }

  // Every address must pass: the browser may connect to any of them.
  if (addresses.length === 0) return `DNS resolution failed for host: ${url.hostname}`;
  for (const { address, family } of addresses) {
    if (isBlockedAddress(address, family)) {
      return `URL host "${url.hostname}" resolves to a blocked address: ${address}`;
    }
  }
  return null;
}

/**
 * Guard run on the URL a tool was called with, before the browser is
 * pointed at it — a clean, immediate error for the common case. Not
 * sufficient on its own: Chrome follows redirects and loads subresources by
 * itself, so `BrowserSession` reruns `checkUrlAllowed` on every request the
 * browser makes (see `installGuards`).
 *
 * Residual gap: each check does its own DNS lookup, and Chrome resolves the
 * name again when it connects. A record that changes between the two (DNS
 * rebinding) can still slip through. See docs/threat-model.md.
 */
export async function assertUrlAllowed(rawUrl: string): Promise<void> {
  const reason = await checkUrlAllowed(rawUrl);
  if (reason) {
    metrics.ssrfBlocks.inc();
    throw new Error(reason);
  }
}

// ---------------------------------------------------------------------------
// Shared Browser connection (one CDP connection per process) behind a
// promise mutex; each MCP session gets its own BrowserContext on top of it.
// ---------------------------------------------------------------------------

let sharedBrowser: Browser | undefined;
let connectPromise: Promise<Browser> | undefined;

/**
 * Endpoints to try, in order, for a configured CDP_URL. Exported for tests.
 *
 * Stock Chrome only accepts a WebSocket at /devtools/browser/<id>, found via
 * its HTTP /json/version endpoint — Playwright does that discovery itself
 * for http(s):// URLs. A bare ws://host:port (which some CDP servers accept
 * directly) therefore gets the http:// form as a fallback.
 */
export function cdpEndpointCandidates(cdpUrl: string): string[] {
  const url = new URL(cdpUrl);
  const bareWs = (url.protocol === "ws:" || url.protocol === "wss:") && url.pathname === "/" && !url.search;
  if (!bareWs) return [cdpUrl];
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return [cdpUrl, url.toString()];
}

/** The client-visible message for a failed CDP connect: Playwright's
 * error embeds the endpoint verbatim — userinfo and query tokens
 * included — plus possibly a response body, and tool errors reach the
 * (merely API-key-holding) MCP client. Only a generic line with URLs
 * redacted may surface; the detailed error goes to server logs only. */
export function cdpConnectErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const firstLine =
    message
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? "unknown error";
  // Replace embedded URLs wholesale rather than echoing a per-parameter
  // redaction: a credentialed endpoint can hide its secret in the PATH
  // (`wss://cdp.example/<token>/devtools/browser/x`) or in a query name
  // the pattern list does not know (`access_key`), both of which survive
  // redactUrl. The endpoint itself is not needed to act on this error.
  return `Could not connect to the CDP backend: ${firstLine.replace(
    /(?:https?|wss?):\/\/[^\s"]+/gi,
    "[CDP endpoint redacted]"
  )}`;
}

async function connect(): Promise<Browser> {
  let lastError: unknown;
  for (const endpoint of cdpEndpointCandidates(config.cdpUrl)) {
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: config.cdpConnectTimeoutMs });
    } catch (err) {
      // Later candidates carry the real cause when an earlier predictable
      // one (bare ws:// against stock Chrome) fails first: log each
      // attempt and report the LAST error, not the first.
      lastError = err;
      logger.warn({ err: redact(err) }, "CDP connect to an endpoint candidate failed");
    }
  }
  throw new Error(cdpConnectErrorMessage(lastError));
}

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  if (!connectPromise) {
    metrics.browserReconnects.inc();
    connectPromise = connect()
      .then((b) => {
        sharedBrowser = b;
        b.on("disconnected", () => {
          if (sharedBrowser === b) logger.warn("browser backend disconnected — will reconnect on next use");
        });
        return b;
      })
      .finally(() => {
        connectPromise = undefined;
      });
  }
  return connectPromise;
}

/** Connect to the browser backend if not already connected; safe to call
 * repeatedly and concurrently. */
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
 * thrown away (reported as unknown, both size fields) rather than kept,
 * so one huge chunked JSON/text reply can't get counted as if it were
 * cheap to hold — the read itself still happens once (Playwright's body()
 * has no partial/streaming form), so this bounds what we *report and
 * retain*, not the single transient read.
 */
interface MeasuredResponseSize {
  /** Legacy single size (encoded when content-length answered, decoded
   * when a body read did), bounded by maxBodyMeasureBytes. */
  sizeBytes?: number;
  /** Wire size from content-length, when present. */
  encodedSizeBytes?: number;
  /** Decoded size from a body read, whenever one happened. */
  decodedSizeBytes?: number;
}

/** How long a fallback body read may take before the size is reported as
 * unknown: this is best-effort statistics on the response-listener path,
 * and a slow-drip chunked (or never-ending streaming) body must not stall
 * header recording and wait_for_response notification behind it. */
const MEASURE_BODY_TIMEOUT_MS = 1000;

export async function measureResponseSize(
  response: Response,
  headers: Record<string, string>,
  timeoutMs: number = MEASURE_BODY_TIMEOUT_MS
): Promise<MeasuredResponseSize> {
  const cl = headers["content-length"];
  if (cl !== undefined) {
    const n = Number(cl);
    if (Number.isFinite(n) && n >= 0) return { sizeBytes: n, encodedSizeBytes: n };
  }

  const contentType = headers["content-type"] ?? "";
  // An event stream never ends, so a full-body read can never settle —
  // report unknown size instead of awaiting it (the response handler's
  // header recording and waiter notification sit behind this await).
  if (/text\/event-stream/i.test(contentType)) return {};
  if (!looksTextLike(contentType)) return {};

  try {
    const bodyPromise = response.body();
    void bodyPromise.catch(() => {});
    const TIMED_OUT = Symbol("measureTimedOut");
    let timer!: ReturnType<typeof setTimeout>;
    const raced = await Promise.race([
      bodyPromise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (raced === TIMED_OUT) return {};
    // Above the cap the measured size is discarded entirely (reported
    // unknown): MAX_BODY_MEASURE_BYTES=0 therefore disables size-by-body-
    // read reporting instead of merely suppressing the legacy field.
    if (raced.length > config.maxBodyMeasureBytes) return {};
    return { sizeBytes: raced.length, decodedSizeBytes: raced.length };
  } catch {
    return {};
  }
}

/** Read a response body bounded by a timeout: Playwright's body() does
 * not settle until the stream ends, so a never-ending chunked or
 * event-stream response would hang the caller indefinitely. Returns
 * null on timeout (the abandoned read's rejection is suppressed);
 * other failures propagate to the caller. */
async function responseBodyWithTimeout(response: Response, timeoutMs: number): Promise<Buffer | null> {
  const bodyPromise = response.body();
  void bodyPromise.catch(() => {});
  const TIMED_OUT = Symbol("bodyTimedOut");
  let timer!: ReturnType<typeof setTimeout>;
  const raced = await Promise.race([
    bodyPromise,
    new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  return raced === TIMED_OUT ? null : raced;
}

/** The HAR body read behind tryReadTextBody, as a standalone function so
 * the live-headers MIME fallback is deterministically testable with a
 * stubbed response (the e2e race window is nearly impossible to hit
 * reliably): when the traffic entry has no mimeType yet — the response
 * listener records headers asynchronously — the LIVE response's
 * content-type decides, so an export in that window keeps the body. */
export async function readTextBodyForHar(
  response: Response | undefined,
  traffic: { failure?: string; status?: number; mimeType?: string }
): Promise<{ bodyText?: string; mimeType?: string; decodedSizeBytes?: number }> {
  let liveMimeType: string | undefined;
  try {
    liveMimeType = response?.headers()["content-type"];
  } catch {
    liveMimeType = undefined;
  }
  const mimeType = traffic.mimeType ?? liveMimeType;
  if (traffic.failure !== undefined) return { mimeType };
  const status = traffic.status;
  if (status !== undefined && status >= 300 && status < 400) return { mimeType };
  if (!looksTextLike(mimeType)) return { mimeType };
  // An event stream never ends: its body() can never settle, so skip
  // it (as measureResponseSize does) instead of hanging a HAR export.
  if (/text\/event-stream/i.test(mimeType ?? "")) return { mimeType };
  if (!response) return { mimeType };
  try {
    const buf = await responseBodyWithTimeout(response, MEASURE_BODY_TIMEOUT_MS);
    if (buf === null) return { mimeType };
    let end = Math.min(buf.length, 65536);
    while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
    return { mimeType, bodyText: buf.subarray(0, end).toString("utf8"), decodedSizeBytes: buf.length };
  } catch {
    return { mimeType };
  }
}

// ---------------------------------------------------------------------------
// Accessibility snapshot refs.
//
// `page.ariaSnapshot({ mode: "ai" })` returns YAML-ish text annotated with a
// `[ref=...]` marker on every node — the same format Playwright's own MCP
// server hands to models. Playwright keeps the ref -> element mapping of a
// page's most recent snapshot and resolves it through its `aria-ref=`
// selector engine, including refs inside iframes. This module only tracks
// which refs the last snapshot handed out, so a ref that is stale (the page
// was mutated since) or was never issued is rejected with a clear error
// instead of being looked up against a page that has moved on.
//
// `aria-ref=` is the engine Playwright's MCP server is built on but is not
// part of the documented selector list; src/e2e/snapshot.test.ts exercises
// it end to end so a Playwright upgrade that changes it fails CI.
// ---------------------------------------------------------------------------

const INLINE_SCHEMES = new Set(["data:", "blob:", "about:"]);

// Exactly the shape Playwright issues (`e12`, or `f3e12` inside a frame).
// Anything looser would let a page plant a "ref" of its own choosing through
// an accessible name, e.g. a button labelled `[ref=e1,text=Delete]`.
const REF_ATTR_RE = /\[ref=((?:f\d+)?e\d+)\]/g;

/** Every ref token in a snapshot. Exported for tests. */
export function parseSnapshotRefs(snapshot: string): Set<string> {
  return new Set([...snapshot.matchAll(REF_ATTR_RE)].map((m) => m[1]));
}

/** Collapse all whitespace runs (including newlines) to a single space and
 * trim — raw innerText is full of layout whitespace. */
function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// Script, style and similar elements carry no readable content; without
// this turndown emits their source text into the markdown.
const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }).remove([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
]);

/** HTML -> Markdown. Exported for tests. */
export function htmlToMarkdown(html: string): string {
  return turndown.turndown(html);
}

// ---------------------------------------------------------------------------
// Sessions and tabs.
//
// One BrowserSession per MCP session: its own BrowserContext (cookies,
// storage), download directory and set of tabs. Everything that is one
// page's worth of state (traffic log, console buffer, issued refs) lives in
// a PageEntry keyed by a random tabId. Tools without a tabId argument act on
// the active tab.
// ---------------------------------------------------------------------------

/** A page-triggered download. `path` is undefined when there is no file to
 * return: it was over MAX_DOWNLOAD_BYTES and discarded right away, or the
 * download failed or was cancelled (`error` then says why). */
interface DownloadRecord {
  filename: string;
  path: string | undefined;
  sizeBytes: number;
  error?: string;
}

/** A registered request rule: the stored rule plus the live Playwright
 * route registration that enforces it. `hits` counts the requests the rule
 * actually disposed of (block/mock/modify), not the ones it fell through. */
interface RegisteredRequestRule {
  id: string;
  rule: StoredRequestRule;
  match: string | RegExp;
  /** The pattern compiled to a RegExp (globs via globToRegexPattern), for
   * matching WebSocket URLs, which Playwright's request routing never sees. */
  patternRe: RegExp;
  hits: number;
  handler: (route: Route, request: Request) => Promise<void>;
  disposable: { dispose(): Promise<void> } | undefined;
}

/** One wait_for_response subscription on a tab (see waitForResponse). */
interface TrafficWaiter {
  notify: (entry: TrafficEntry) => void;
  fail: (err: Error) => void;
}

interface PageEntry {
  page: Page;
  traffic: TrafficEntry[];
  counter: number;
  byRequest: WeakMap<Request, TrafficEntry>;
  /** The live Playwright `Response` behind each traffic entry, kept so
   * get_response_body can read a body on demand. Keyed by the (serialized)
   * entry itself, never stored on it — and a WeakMap, so an entry the
   * traffic log drops takes its response with it. */
  responses: WeakMap<TrafficEntry, Response>;
  /** Set-Cookie attribute metadata per traffic entry (names/flags only —
   * never values), parsed from the response headers before they are
   * scrubbed for storage. Keyed like `responses`, never serialized into
   * the traffic log itself; `audit_page` reads it back from here. */
  cookieMeta: WeakMap<TrafficEntry, CookieMeta[]>;
  /** Entries whose response listener has finished recording (status,
   * headers, sizes) — the completion point wait_for_response's scan path
   * must require, so a call landing mid-listener cannot return a
   * half-recorded entry the subscribe path would never have returned. */
  completedResponses: WeakSet<TrafficEntry>;
  /** wait_for_response waiters, notified as each response completes.
   * Registered synchronously with the wait so no arrival is missed
   * between scanning the log and subscribing. `fail` settles the waiter
   * promptly when its tab/session goes away, instead of leaving the call
   * to run out its full timeout. */
  trafficWaiters: Set<TrafficWaiter>;
  /** Set by the request guard just before it aborts a top-level
   * navigation, read by gotoGuarded to turn Chrome's generic
   * ERR_BLOCKED_BY_CLIENT into a clear error. `at` scopes the record to
   * the goto attempt that was in flight when it was written. */
  lastBlockedNavigation: { url: string; reason: string; at: number } | undefined;
  /** Subresource hosts the request guard recently allowed for this tab,
   * with when. Cleared on main-frame navigation; entries expire quickly. */
  seenHostsThisNav: Map<string, number>;
  consoleEvents: ConsoleEvent[];
  consoleCounter: number;
  /** WebSocket connections and messages, bounded (see websocket-log.ts). */
  webSockets: WebSocketLog;
  /** JavaScript dialogs this tab showed, newest last, bounded. */
  dialogEvents: DialogRecord[];
  dialogCounter: number;
  /** Emulation overrides in force on this tab (see the `emulate` tool).
   * Empty when nothing is overridden. */
  emulation: EmulationState;
  /** The CDP session the emulation overrides were applied on — they live
   * and die with that session, so it is kept (and reused) for the page's
   * lifetime rather than detached after each `emulate` call. */
  emulationCdp: CDPSession | undefined;
  /** Network/CPU throttling in force on this tab (see the
   * set_network_conditions tool), re-applied when the page is recreated
   * like the emulation overrides. */
  networkConditions: NetworkConditionsState;
  /** Refs issued by the last snapshot() of this tab; empty when stale. */
  refs: Set<string>;
  snapshotStale: boolean;
  /** Bumped by every invalidation, so a snapshot that was in flight while
   * the page changed can tell it is already out of date. */
  snapshotGeneration: number;
  /** The last snapshot text handed out for this tab (bounded by
   * MAX_RESPONSE_BYTES, like the return itself) and the URL it was taken
   * at — the baseline for `snapshot({diff: true})`. Survives
   * invalidation on purpose: a mutation is exactly what a diff is taken
   * after. Replaced by every successful snapshot. */
  previousSnapshot: { url: string; text: string; truncated: boolean } | undefined;
  /** Downloads triggered from this tab, newest last. */
  downloads: DownloadRecord[];
  /** Saves still in progress for this tab; download_file waits for them. */
  pendingDownloads: Set<Promise<void>>;
  /** Tail of this tab's queue of mutating operations — see mutate(). */
  queue: Promise<unknown>;
  /** Serializes snapshot() calls on this tab (see snapshot()). */
  snapshotQueue: Promise<unknown>;
  /** Set by closeTab(): queued mutations reject cleanly instead of
   * executing against the closed page object. */
  tabClosing: boolean;
  /** True while recreatePage() is swapping the page out. */
  recreating: boolean;
  /** A tracked page closed while recreating was set: onPageClosed
   * discarded the close, so recreatePage's finally replays the tab
   * deletion (no swap happened, or the fresh page itself closed after
   * swapping) — otherwise the tab would point at a closed page forever. */
  closePendingWhileRecreating: boolean;
  /** Origin (or "" for context-wide) this tab granted geolocation to via
   * emulate; undefined when it holds no such grant. */
  geoGrantedOrigin?: string;
}

/** The storage kinds the get_storage/set_storage tools address. */
export type StorageKind = "local" | "session";

class BrowserSession {
  readonly id: string;
  /** The connection this session's context lives on. After a reconnect the
   * shared browser is a different object and this session is dead. */
  readonly browser: Browser;
  readonly context: BrowserContext;
  /** Per-session scratch dir for downloaded files; removed in close(). */
  readonly tempDir: string;
  private pages: Map<string, PageEntry> = new Map();
  private activeTabId = "";
  /** Session-wide, so two tabs downloading concurrently never collide. */
  private downloadCounter = 0;
  /** Every download still on disk, oldest first, for MAX_DOWNLOADS eviction. */
  private downloadOrder: { entry: PageEntry; record: DownloadRecord }[] = [];
  private pendingDownloadCount = 0;
  // The context's 'page' event fires for pages this session opens itself
  // (before newPage() even resolves) as well as for popups. While one of
  // our own newPage() calls is in flight, new pages are parked in
  // `unclaimedPages` and sorted out once it resolves — see openPage().
  private pendingOwnPages = 0;
  private ownPages = new WeakSet<Page>();
  private unclaimedPages: Page[] = [];
  private closed = false;
  /** How this session answers JavaScript dialogs on every tab.
   * Session-wide (not per tab): a page blocks on its dialog, so there is
   * no moment to ask the caller which tab's policy applies. Dismissing
   * matches what Playwright did before dialogs were handled at all. */
  private dialogPolicy: DialogPolicy = { action: "dismiss" };
  /** A one-shot policy for the next dialog only (see set_dialog_handler). */
  private nextDialogPolicy: DialogPolicy | undefined = undefined;
  /** Session-wide request rules (see add_request_rule), in registration
   * order. Every rule is its own context route, registered after the
   * guard's, so Playwright runs the newest rule first and a modify rule's
   * fallback() walks back down the chain to the guard. */
  private requestRules: RegisteredRequestRule[] = [];
  /** Serializes rule registration/removal so the MAX_REQUEST_RULES cap
   * cannot be raced by concurrent calls. */
  private requestRulesQueue: Promise<unknown> = Promise.resolve();
  /** While loadState restores storage, Playwright opens a temporary page
   * in this context to seed each origin. Pages that appear in that window
   * are parked here instead of being adopted as tabs at once (see
   * adoptPopup), then adopted for real once the restore finishes — the
   * temporary page itself is closed by then and skipped. */
  private stateRestoreDepth = 0;
  private stateRestorePages: Page[] = [];
  /** Serializes loadState/saveState against each other: setStorageState
   * clears then seeds in several awaited steps, so two concurrent
   * restores (or a save racing a restore) could interleave into state
   * that matches neither input. */
  private storageStateQueue: Promise<unknown> = Promise.resolve();
  /** This session's bounded activity log (get_session_log): in-memory,
   * redacted argument summaries, dropped with the session. */
  private sessionLog = new SessionLogStore(config.maxSessionLogEntries);
  /** Per-host guard-verdict coalescing + short blocked-verdict cache for
   * the request/WebSocket layers (see HostVerdictCoalescer). */
  private readonly hostVerdicts = new HostVerdictCoalescer((url) => checkUrlAllowed(url));
  /** Origins (or "" for context-wide) this session granted the
   * geolocation permission to via emulate, REFCOUNTED per origin (a tab
   * holds at most one entry — its current `geoGrantedOrigin`): the
   * permission is revoked only when the last tab holding ANY grant
   * releases it. A plain Set strands a tab's previous origin on re-grant
   * and revokes a surviving tab's grant on a same-origin sibling's close.
   * Mutations run under `geoQueue` so a grant and a context-wide revoke
   * from two tabs cannot interleave (grant lands, bookkeeping pending,
   * another tab's reset clears permissions underneath it). */
  private readonly geoGrantCounts = new Map<string, number>();
  private geoQueue: Promise<unknown> = Promise.resolve();

  private withGeoLock<T>(op: () => Promise<T>): Promise<T> {
    const run = this.geoQueue.then(op, op);
    this.geoQueue = run.catch(() => {});
    return run;
  }

  /** Synchronous bookkeeping only (callers hold the geo lock when the
   * matching clearPermissions must be ordered): drop `entry`'s tracked
   * grant, decrementing its origin's count. */
  private untrackGeoGrant(entry: PageEntry): void {
    const origin = entry.geoGrantedOrigin;
    if (origin === undefined) return;
    entry.geoGrantedOrigin = undefined;
    const count = (this.geoGrantCounts.get(origin) ?? 0) - 1;
    if (count <= 0) this.geoGrantCounts.delete(origin);
    else this.geoGrantCounts.set(origin, count);
  }

  /** Revoke the context permission iff no tab holds any grant. */
  private async clearGeolocationPermissionsIfUnusedLocked(): Promise<void> {
    if (this.geoGrantCounts.size === 0) {
      await this.context.clearPermissions().catch(() => {});
    }
  }

  private constructor(id: string, browser: Browser, context: BrowserContext, tempDir: string) {
    this.id = id;
    this.browser = browser;
    this.context = context;
    this.tempDir = tempDir;
  }

  /** Build a session on a fresh context. The guards are installed (and
   * awaited) before the first page exists, so no request can precede them. */
  static async create(id: string, browser: Browser): Promise<BrowserSession> {
    const context = await browser.newContext({
      serviceWorkers: guardEnabled() && config.blockServiceWorkers ? "block" : "allow",
    });
    let tempDir: string | undefined;
    try {
      tempDir = await fsp.mkdtemp(join(tmpdir(), "mcp-browser-"));
      const session = new BrowserSession(id, browser, context, tempDir);
      // Capture pristine fetch/TextDecoder/AbortController/performance.now
      // BEFORE any page script runs, in non-writable, non-configurable
      // window bindings. replay_request's in-page fetch uses these, so a
      // visited page that replaces window.fetch cannot intercept (and
      // exfiltrate) captured cross-origin credentials being replayed —
      // page.evaluate otherwise runs in the page's main world, where a
      // patched fetch sees every argument. Init scripts run before page
      // scripts on every navigation/popups in this context.
      await context.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        const capture = (name: string, value: unknown): void => {
          Object.defineProperty(w, name, { value, writable: false, configurable: false });
        };
        capture("__mcpBrowserFetch", window.fetch.bind(window));
        capture("__mcpBrowserTextDecoder", window.TextDecoder);
        capture("__mcpBrowserAbortController", window.AbortController);
        capture("__mcpBrowserNow", window.performance.now.bind(window.performance));
      });
      await session.installGuards();
      session.installDownloadHandler();
      session.installPopupHandler();
      const page = await session.openPage();
      await session.guardPage(page);
      session.activeTabId = session.registerPage(page);
      return session;
    } catch (err) {
      await context.close().catch(() => {});
      if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  // -------------------------------------------------------------------
  // Tab bookkeeping
  // -------------------------------------------------------------------

  /** The PageEntry for the currently-active tab. */
  private active(): PageEntry {
    const entry = this.pages.get(this.activeTabId);
    if (!entry) throw new Error("No open tab in this session — call new_tab first");
    return entry;
  }

  /** Look up a tab by id, or the active tab when no id is given. */
  private tab(tabId?: string): PageEntry {
    if (tabId === undefined) return this.active();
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

  /** context.newPage() for pages this session creates itself, so the popup
   * handler doesn't also adopt them as popups. */
  private async openPage(): Promise<Page> {
    this.pendingOwnPages++;
    try {
      const page = await this.context.newPage();
      this.ownPages.add(page);
      return page;
    } finally {
      if (--this.pendingOwnPages === 0) {
        const parked = this.unclaimedPages;
        this.unclaimedPages = [];
        for (const page of parked) {
          if (!this.ownPages.has(page)) this.adoptPopup(page);
        }
      }
    }
  }

  /** Track a Page as a new tab and attach its listeners. Does not change
   * the active tab. */
  private registerPage(page: Page): string {
    // A page that already has an entry keeps it: registering twice would
    // double-attach every listener (two traffic logs, two guard
    // sessions) for one physical page.
    const existing = this.findTabIdByPage(page);
    if (existing !== undefined) return existing;
    // Regenerate on collision: blindly setting the map would overwrite a
    // live tab entry and strand its (still open) Page unreachable.
    let tabId = randomBytes(4).toString("hex");
    while (this.pages.has(tabId)) tabId = randomBytes(4).toString("hex");
    const entry: PageEntry = {
      page,
      traffic: [],
      counter: 0,
      byRequest: new WeakMap(),
      responses: new WeakMap(),
      cookieMeta: new WeakMap(),
      completedResponses: new WeakSet(),
      trafficWaiters: new Set(),
      lastBlockedNavigation: undefined,
      seenHostsThisNav: new Map(),
      consoleEvents: [],
      consoleCounter: 0,
      webSockets: new WebSocketLog(truncateText, MAX_URL_BYTES),
      dialogEvents: [],
      dialogCounter: 0,
      emulation: {},
      emulationCdp: undefined,
      networkConditions: { ...DEFAULT_NETWORK_CONDITIONS },
      refs: new Set(),
      snapshotStale: true,
      snapshotGeneration: 0,
      previousSnapshot: undefined,
      downloads: [],
      pendingDownloads: new Set(),
      queue: Promise.resolve(),
      snapshotQueue: Promise.resolve(),
      tabClosing: false,
      recreating: false,
      closePendingWhileRecreating: false,
    };
    this.pages.set(tabId, entry);
    this.attachListeners(page, entry);
    return tabId;
  }

  /** Adopt a page the site opened itself (target="_blank", window.open) as
   * a tab. Deliberately leaves the active tab alone: a popup showing up
   * mid-task shouldn't yank it out from under the caller — list_tabs /
   * switch_tab find and focus it. Popups past MAX_TABS are closed. */
  private adoptPopup(page: Page): void {
    // Our own pages (openPage) are registered by their creators, never
    // adopted as popups — including a late `page` event for one of them.
    if (this.closed || page.isClosed() || this.ownPages.has(page)) return;
    if (this.findTabIdByPage(page) !== undefined) return;
    // A page appearing while a storage-state restore is running is parked,
    // not adopted: Playwright's restore page must not become a tab (and
    // must not be closed by the MAX_TABS check below mid-restore).
    // loadState adopts whatever is still open once the restore completes.
    if (this.stateRestoreDepth > 0) {
      // Never close an arriving page while restoring below the park cap:
      // adoptPopup cannot tell a genuine popup from Playwright's own
      // per-origin seeding page (which arrives early, before any hostile
      // flood), and closing the seed page mid-setStorageState fails the
      // restore after state was already cleared. The park is still capped
      // (MAX_TABS + slack): past it, arriving pages are closed — they are
      // necessarily later arrivals, never the early seed page — so a
      // window.open flood during a restore cannot grow browser targets
      // without bound. Closed-park pruning runs only at the cap (and at
      // adoption), not on every arrival.
      const parkCap = config.maxTabs + 8;
      if (this.stateRestorePages.length >= parkCap) {
        this.stateRestorePages = this.stateRestorePages.filter((parked) => !parked.isClosed());
      }
      if (this.stateRestorePages.length >= parkCap) {
        logger.warn({ sessionId: this.id, maxTabs: config.maxTabs }, "popup closed: state-restore park at cap");
        page.close().catch(() => {});
        return;
      }
      this.stateRestorePages.push(page);
      return;
    }
    if (this.pages.size >= config.maxTabs) {
      logger.warn({ sessionId: this.id, maxTabs: config.maxTabs }, "popup closed: session is at MAX_TABS");
      page.close().catch(() => {});
      return;
    }
    const tabId = this.registerPage(page);
    if (!this.pages.has(this.activeTabId)) this.activeTabId = tabId;
    // A popup is already loading by the time we hear of it, so its guard
    // attaches late: re-check where it ended up, and drop it if that (or
    // attaching the guard) fails.
    void (async () => {
      try {
        await this.guardPage(page);
        const reason = guardEnabled() && /^https?:/i.test(page.url()) ? await checkUrlAllowed(page.url()) : null;
        if (!reason) return;
        metrics.ssrfBlocks.inc();
        logger.warn({ sessionId: this.id, reason: redactUrlsInText(reason) }, "popup closed by the SSRF guard");
      } catch (err) {
        if (page.isClosed()) return;
        logger.warn({ sessionId: this.id, err: redact(err) }, "popup closed: could not attach the SSRF guard");
      }
      await page.close().catch(() => {});
    })();
  }

  private installPopupHandler(): void {
    this.context.on("page", (page) => {
      if (this.pendingOwnPages === 0) this.adoptPopup(page);
      // While our own page is opening, arrivals cannot be told apart — so
      // NOTHING is closed here: overflow candidates are parked uncapped
      // for this brief window and openPage's finally flush closes the
      // non-own excess once the own page is known (closing blind here
      // could kill the session's own just-opened page mid-creation).
      else this.unclaimedPages.push(page);
    });
  }

  /**
   * Run an operation that changes a tab, one at a time per tab. A client
   * may send several tool calls at once; without this, two clicks could
   * both pass the stale-snapshot check before either had invalidated it,
   * and two navigations would trample each other's outcome. Reads (get_html,
   * snapshot, screenshot, ...) are not queued.
   */
  private mutate<T>(entry: PageEntry, op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // Guard at EXECUTION time (not enqueue): a call cancelled or tab-closed
    // while queued must reject cleanly here instead of running against a
    // replacement/closed page when its turn comes.
    const guarded = entry.queue.then(async () => {
      if (signal?.aborted) throw new Error("Cancelled by the client before it started");
      if (entry.tabClosing || entry.page.isClosed()) {
        throw new Error("Tab closed — the operation was cancelled before it started");
      }
      return op();
    });
    entry.queue = guarded.catch(() => {});
    return guarded;
  }

  /** A page went away on its own (window.close(), crash, closed by the
   * backend): drop its tab so nothing keeps targeting a dead page. */
  private onPageClosed(page: Page): void {
    const tabId = this.findTabIdByPage(page);
    if (tabId === undefined) return; // closed via closeTab()/recreatePage(), already handled
    const entry = this.pages.get(tabId);
    // Mid-recovery the tab is about to get a fresh page: it stays — but
    // remember the close, because if the fresh page cannot be swapped in,
    // recreatePage's finally must still drop this tab instead of leaving
    // it pointing at a closed page.
    if (entry?.recreating) {
      entry.closePendingWhileRecreating = true;
      return;
    }
    this.pages.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.pages.keys().next().value ?? "";
    }
    if (entry !== undefined) {
      this.failTrafficWaiters(entry, new Error("Tab closed while waiting for a response"));
      // A self-closed tab holding a geolocation grant releases it (revoking
      // the context permission when no other tab retains one).
      this.forgetGeolocationGrant(entry);
    }
  }

  /** Drop one tab's tracked geolocation grant (refcount decrement); when
   * the last holder releases, revoke the context permission outright.
   * The revoke check re-runs under the geo lock, so a grant landing
   * between the decrement and the locked check suppresses the clear. */
  private forgetGeolocationGrant(entry: PageEntry): void {
    this.untrackGeoGrant(entry);
    void this.withGeoLock(() => this.clearGeolocationPermissionsIfUnusedLocked()).catch(() => {});
  }

  private async clearGeolocationPermissionsIfUnused(): Promise<void> {
    await this.withGeoLock(() => this.clearGeolocationPermissionsIfUnusedLocked());
  }

  /** Settle every wait_for_response waiter on a tab with `err` (tab or
   * session going away): the waiter stops holding its timer and the call
   * rejects promptly instead of running out its full timeout. */
  private failTrafficWaiters(entry: PageEntry, err: Error): void {
    const waiters = [...entry.trafficWaiters];
    entry.trafficWaiters.clear();
    for (const waiter of waiters) waiter.fail(err);
  }

  // -------------------------------------------------------------------
  // Guards
  // -------------------------------------------------------------------

  /**
   * `assertUrlAllowed` only ever sees the URL a tool was called with; Chrome
   * follows redirects, loads subresources and opens WebSockets on its own,
   * so the same check has to run on everything the browser requests. Two
   * interception layers do that, because neither is complete alone:
   *
   *  - `context.route()` (here) covers every page, popup and frame of the
   *    context from its very first request — but Playwright never routes
   *    redirect hops; the browser follows those by itself.
   *  - a CDP Fetch session per page (`guardPage`) sees every hop of every
   *    request that page's target makes, redirects included.
   *
   * What is left uncovered is documented in docs/threat-model.md.
   *
   * Request rules (add_request_rule) register their context routes after
   * this handler, so by Playwright's ordering (later-registered routes run
   * first) a rule sees every request before the guard does. That is safe
   * only because of how each action disposes of the request: block aborts
   * and mock fulfills locally (nothing reaches the network), and modify
   * hands the request on with route.fallback() — never continue() — so it
   * still arrives here and is judged. See handleRequestRule.
   */
  private async installGuards(): Promise<void> {
    if (!guardEnabled()) return;

    await this.context.route("**/*", async (route) => {
      const request = route.request();
      // request.frame() throws for requests with no frame, and a popup's
      // first request can precede its registration; a missing entry only
      // skips the host cache and the friendly navigation error, never the
      // check itself.
      let entry: PageEntry | undefined;
      let isMainFrame = false;
      try {
        const frame = request.frame();
        entry = this.findEntryByPage(frame.page());
        isMainFrame = frame.parentFrame() === null;
      } catch {
        entry = undefined;
      }
      const navigation = request.isNavigationRequest();
      const reason = await this.verdict(request.url(), navigation, entry);
      if (reason) {
        if (navigation && isMainFrame && entry)
          entry.lastBlockedNavigation = { url: request.url(), reason, at: Date.now() };
        await route.abort("blockedbyclient").catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });

    if (config.ssrfGuardWebSockets) {
      // Request interception never sees WebSocket handshakes, so they get
      // their own route: checked as the equivalent http(s) URL, then either
      // passed through to the real server or closed.
      await this.context.routeWebSocket(/.*/, async (ws) => {
        const wsHttpUrl = ws.url().replace(/^ws/i, "http");
        let hostKey = wsHttpUrl;
        try {
          hostKey = new URL(wsHttpUrl).host;
        } catch {
          /* keep the raw string as its own key */
        }
        const reason = await this.hostVerdicts.checkHost(wsHttpUrl, hostKey);
        if (reason) {
          metrics.ssrfBlocks.inc();
          await ws.close({ code: 1008, reason: "blocked by SSRF guard" }).catch(() => {});
          return;
        }
        // Request rules register as context.route handlers, which
        // Playwright never invokes for WebSocket handshakes — so the
        // newest matching BLOCK rule is applied here directly (mock and
        // modify have no WebSocket equivalent and do not apply).
        for (let i = this.requestRules.length - 1; i >= 0; i--) {
          const registered = this.requestRules[i] as RegisteredRequestRule;
          if (registered.rule.action !== "block") continue;
          if (!requestRuleApplies(registered.rule, "websocket")) continue;
          registered.patternRe.lastIndex = 0;
          if (!registered.patternRe.test(ws.url())) continue;
          registered.hits++;
          await ws.close({ code: 1008, reason: "blocked by request rule" }).catch(() => {});
          return;
        }
        ws.connectToServer();
      });
    }
  }

  /** Recently counted blocked URLs, for exactly-once metric increments
   * across the two guard layers (see countSsrfBlock). */
  private readonly countedBlocks = new Map<string, number>();

  /** Increment `mcp_ssrf_blocks_total` at most once per URL per short
   * window: both guard layers judge the same blocked request (the
   * context route and the per-page CDP Fetch session pause it
   * independently), and counting in both would double-count — while
   * counting in only one layer misses the requests only the other layer
   * ever sees (workers, pre-guard popups, redirect hops). The window is
   * far longer than the gap between the two layers' verdicts on one
   * request and far shorter than a human-paced repeat. */
  private countSsrfBlock(rawUrl: string): void {
    // Keyed by a bounded prefix, not the full URL: the map is capped at
    // 1000 entries, but a page could otherwise pin ~1000 × a megabyte-long
    // URL each. Two URLs sharing the prefix count once per window — the
    // metric's exactly-once purpose is preserved approximately.
    const key = rawUrl.slice(0, 256);
    const now = Date.now();
    if (now - (this.countedBlocks.get(key) ?? -Infinity) < 250) return;
    if (this.countedBlocks.size >= 1000) {
      for (const [k, at] of this.countedBlocks) {
        if (now - at >= 250) this.countedBlocks.delete(k);
      }
      if (this.countedBlocks.size >= 1000) this.countedBlocks.clear();
    }
    this.countedBlocks.set(key, now);
    metrics.ssrfBlocks.inc();
  }

  /** Decide one browser-initiated request: the block reason, or null. */
  private async verdict(rawUrl: string, navigation: boolean, entry: PageEntry | undefined): Promise<string | null> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      this.countSsrfBlock(rawUrl);
      return "unparseable URL";
    }
    const http = url.protocol === "http:" || url.protocol === "https:";
    // data:, blob: and about: documents and resources are inline, with no
    // network component. ws:/wss: belong to the WebSocket route. Any other
    // non-http(s) scheme (file:, ftp:, chrome-extension:, ...) falls through
    // to checkUrlAllowed, which rejects it — as a navigation or as a
    // subresource, rather than trusting the browser to refuse it.
    if (INLINE_SCHEMES.has(url.protocol) || url.protocol === "ws:" || url.protocol === "wss:") return null;
    // Subresources reuse a host's verdict for a few seconds, so a page with
    // hundreds of requests to one host costs one DNS lookup, not hundreds.
    // The verdict is only trusted briefly: a page must not be able to bank
    // an approval and spend it after repointing the name somewhere private.
    const cacheable = http && !navigation;
    const now = Date.now();
    if (cacheable && now - (entry?.seenHostsThisNav.get(url.host) ?? -Infinity) < HOST_VERDICT_TTL_MS) return null;
    // Blocked verdicts are coalesced + briefly cached (1s) by host:
    // thousands of subresources to one private-resolving host must not
    // each queue a DNS lookup on the shared threadpool. Allowed verdicts
    // are never banked by the coalescer — the 5s seen-hosts cache above
    // is the only allowance reuse, and it expires on navigation.
    const reason = await this.hostVerdicts.checkHost(rawUrl, url.host);
    // Cache ONLY allowed verdicts in seenHostsThisNav: a blocked verdict
    // must never be banked as an approval for the next few seconds.
    if (reason) {
      this.countSsrfBlock(rawUrl);
    } else if (cacheable && entry) {
      const seen = entry.seenHostsThisNav;
      if (seen.size >= MAX_CACHED_HOSTS) {
        for (const [host, at] of seen) if (now - at >= HOST_VERDICT_TTL_MS) seen.delete(host);
        if (seen.size >= MAX_CACHED_HOSTS) seen.clear();
      }
      seen.set(url.host, now);
    }
    return reason;
  }

  /**
   * Attach the per-page half of the guard (see installGuards): a CDP Fetch
   * session that pauses every request of this page's target — crucially
   * including each redirect hop — and fails the ones the guard rejects.
   * There is no exception for request rules: a request to a destination
   * the guard blocks fails here even when a block or mock rule matches
   * it, so no rule (and no mistake in matching one) can let it through.
   * Must be awaited before the page is navigated. Throws if the backend
   * can't do it: an unguarded page is worse than no page.
   */
  private async guardPage(page: Page): Promise<void> {
    if (!guardEnabled()) return;
    // Session creation has no timeout option (the same hazard historyStep
    // races for the emulation session): against a stalled CDP backend the
    // bare await would never settle — wedging session creation, new_tab,
    // or the mutation queue behind a page recreation. Race it at the
    // navigation budget and throw so callers close the page; a session
    // that settles after the race is lost is detached again (its page is
    // being closed by the caller, never put into service).
    const creation = this.context.newCDPSession(page);
    let sessionTimer!: ReturnType<typeof setTimeout>;
    let cdp: CDPSession;
    try {
      cdp = await Promise.race([
        creation,
        new Promise<never>((_resolve, reject) => {
          sessionTimer = setTimeout(
            () => reject(new Error(`CDP session creation timed out after ${config.navTimeoutMs}ms`)),
            config.navTimeoutMs
          );
        }),
      ]);
    } catch (err) {
      creation.then(
        (late) => late.detach().catch(() => {}),
        () => {}
      );
      throw err;
    } finally {
      clearTimeout(sessionTimer);
    }
    const mainFrameId = (await cdp.send("Page.getFrameTree", undefined, { timeout: config.navTimeoutMs })).frameTree
      .frame.id;
    cdp.on("Fetch.requestPaused", (event) => {
      void (async () => {
        // Fail closed: a request this handler can't judge is failed, never
        // left paused (a hung page) or waved through.
        let reason: string | null = "SSRF guard error";
        try {
          const entry = this.findEntryByPage(page);
          const navigation = event.resourceType === "Document";
          reason = await this.verdict(event.request.url, navigation, entry);
          if (reason && navigation && event.frameId === mainFrameId && entry) {
            entry.lastBlockedNavigation = { url: event.request.url, reason, at: Date.now() };
          }
        } catch (err) {
          logger.error({ sessionId: this.id, err: redact(err) }, "SSRF guard failed to judge a request");
        }
        // Either call rejects only if the page went away meanwhile.
        await (
          reason
            ? cdp.send(
                "Fetch.failRequest",
                { requestId: event.requestId, errorReason: "BlockedByClient" },
                { timeout: config.navTimeoutMs }
              )
            : cdp.send("Fetch.continueRequest", { requestId: event.requestId }, { timeout: config.navTimeoutMs })
        ).catch(() => {});
      })();
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, { timeout: config.navTimeoutMs });
  }

  // -------------------------------------------------------------------
  // Request rules (add_request_rule / list_request_rules /
  // remove_request_rule): session-wide, context-level rules. Each rule is
  // registered as its own context.route() AFTER the SSRF guard's handler
  // (installGuards ran at session creation), so Playwright's ordering —
  // later-registered routes run first, fallback() passes to earlier ones —
  // puts the newest rule first and the guard last. handleRequestRule is
  // written against exactly that: a rule may abort or fulfill locally, or
  // fall back toward the guard, but it must never continue() a request to
  // the network itself, because that would skip the guard (and the
  // per-page CDP Fetch layer would then be the only check left, and only
  // for hops it sees). Mocked/redirected traffic still flows through the
  // page's request/response listeners, so it lands in the traffic log
  // like any other request.
  // -------------------------------------------------------------------

  private withRequestRulesLock<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // Execution-time abort check, like mutate()/withStorageStateLock: a
    // rule op cancelled while queued behind the lock must not register
    // when its turn comes (it would leave a live rule the client believes
    // was cancelled).
    const guarded = async (): Promise<T> => {
      if (signal?.aborted) throw new Error("Cancelled by the client before it started");
      return op();
    };
    const run = this.requestRulesQueue.then(guarded, guarded);
    this.requestRulesQueue = run.catch(() => {});
    return run;
  }

  /** Dispose of one request under its rule. Never throws into Playwright:
   * a route handler that rejects leaves the request stalled. */
  private async handleRequestRule(registered: RegisteredRequestRule, route: Route, request: Request): Promise<void> {
    try {
      if (!requestRuleApplies(registered.rule, request.resourceType())) {
        await route.fallback().catch(() => {});
        return;
      }
      registered.hits++;
      const rule = registered.rule;
      if (rule.action === "block") {
        await route.abort("blockedbyclient").catch(() => {});
      } else if (rule.action === "mock") {
        // Fulfilling never touches the network, so no destination can be
        // reached that the guard would block. A content-type in `headers`
        // would fight the explicit contentType, so it is dropped.
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(rule.headers ?? {})) {
          if (name.toLowerCase() === "content-type") continue;
          // Dedupe case-insensitively: "X-A" and "x-a" are one header, and
          // sending both would duplicate it on the wire.
          for (const existing of Object.keys(headers)) {
            if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
          }
          headers[name] = value;
        }
        await route
          .fulfill({ status: rule.status, contentType: rule.contentType, body: rule.body ?? "", headers })
          .catch(() => {});
      } else {
        // Modify: rewrite the headers, then fall back — the next handler
        // down the chain (an older rule, and ultimately the SSRF guard's
        // context route, which judges the URL and continues or aborts)
        // still gets its say. Removing a header is setting it undefined,
        // the spelling Playwright documents for fallback().
        const headers: Record<string, string | undefined> = { ...request.headers() };
        for (const name of rule.removeHeaders ?? []) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === name.toLowerCase()) headers[key] = undefined;
          }
        }
        for (const [name, value] of Object.entries(rule.headers ?? {})) {
          // Replace, don't duplicate: the captured headers arrive with
          // Playwright's casing (lower-case) and the rule's with the
          // caller's, so setting `Authorization` beside an existing
          // `authorization` would send both values. Delete any existing
          // key case-insensitively first (later rule headers win over
          // earlier ones the same way).
          for (const existing of Object.keys(headers)) {
            if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
          }
          headers[name] = value;
        }
        await route.fallback({ headers: headers as Record<string, string> }).catch(() => {});
      }
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
    }
  }

  private async unregisterRequestRule(registered: RegisteredRequestRule): Promise<void> {
    try {
      if (registered.disposable) await registered.disposable.dispose();
      else await this.context.unroute(registered.match, registered.handler);
    } catch {
      // Already gone (context closing); make sure the handler is unhooked.
      await this.context.unroute(registered.match, registered.handler).catch(() => {});
    }
  }

  /** Register a session-wide request rule on the context, so it applies
   * to every tab (present and future, popups included). Returns the rule
   * as stored, with its id. */
  addRequestRule(input: RequestRuleInput, signal?: AbortSignal): Promise<{ id: string } & StoredRequestRule> {
    return this.withRequestRulesLock(async () => {
      if (this.requestRules.length >= MAX_REQUEST_RULES) {
        throw new Error(
          `Session already has the maximum of ${MAX_REQUEST_RULES} request rules — remove one with remove_request_rule first`
        );
      }
      const rule = validateRequestRule(input, { allowCookies: config.allowCookies });
      const parsed = parseUrlPattern(rule.urlPattern);
      // Regenerate on collision: ids are the caller's only handle for
      // removal, so a duplicate would strand one rule behind the other.
      let id = randomBytes(4).toString("hex");
      while (this.requestRules.some((r) => r.id === id)) {
        id = randomBytes(4).toString("hex");
      }
      const registered: RegisteredRequestRule = {
        id,
        rule,
        match: parsed.match,
        patternRe: parsed.kind === "regex" ? (parsed.match as RegExp) : new RegExp(globToRegexPattern(rule.urlPattern)),
        hits: 0,
        disposable: undefined,
        handler: async (route, request) => {
          await this.handleRequestRule(registered, route, request);
        },
      };
      const maybeDisposable = (await this.context.route(registered.match, registered.handler)) as
        { dispose(): Promise<void> } | undefined;
      if (maybeDisposable && typeof maybeDisposable.dispose === "function") {
        registered.disposable = maybeDisposable;
      }
      this.requestRules.push(registered);
      return { id, ...rule };
    }, signal);
  }

  /** Every rule in force, with its hit count. Bodies are shown truncated
   * to 200 chars — this is a listing, not a retrieval. */
  listRequestRules(): ({ id: string; hits: number } & StoredRequestRule)[] {
    return this.requestRules.map((registered) => {
      const { body, ...rest } = registered.rule;
      return {
        id: registered.id,
        ...rest,
        ...(body !== undefined ? { body: truncateChars(body, 200) } : {}),
        hits: registered.hits,
      };
    });
  }

  /** Remove one rule by id, or every rule when no id is given. */
  removeRequestRule(id?: string, signal?: AbortSignal): Promise<{ removed: number }> {
    return this.withRequestRulesLock(async () => {
      if (id === undefined) {
        const all = this.requestRules;
        this.requestRules = [];
        for (const registered of all) await this.unregisterRequestRule(registered);
        return { removed: all.length };
      }
      const index = this.requestRules.findIndex((r) => r.id === id);
      if (index === -1) throw new Error(`Unknown request rule id: ${id} — see list_request_rules`);
      const [registered] = this.requestRules.splice(index, 1);
      await this.unregisterRequestRule(registered);
      return { removed: 1 };
    }, signal);
  }

  /** Save downloads to tempDir, attributed to whichever tab triggered them. */
  private installDownloadHandler(): void {
    this.context.on("download", (download) => {
      const entry = this.findEntryByPage(download.page());
      // Not attributable to a tab, or the session already has as many saves
      // in flight as it may keep files: cancel rather than let a page queue
      // up unbounded writes to the download directory.
      if (!entry) {
        download.cancel().catch(() => {});
        return;
      }
      const filename = safeFilename(download.suggestedFilename());
      // Every attempt is recorded, failed ones included: download_file must
      // report the newest attempt, not quietly return the file before it.
      const remember = async (record: DownloadRecord) => {
        entry.downloads.push(record);
        // Only records still ON DISK count toward MAX_DOWNLOADS eviction:
        // a failed/cancelled/oversized attempt must never evict (and
        // delete) a good file another tab is holding. Failed records are
        // kept only as the tab's newest attempt — the one download_file
        // reports — older attempts are unreachable and dropped.
        const newestIndex = entry.downloads.length - 1;
        entry.downloads = entry.downloads.filter((r, i) => r.path !== undefined || i === newestIndex);
        if (record.path === undefined) return;
        this.downloadOrder.push({ entry, record });
        while (this.downloadOrder.length > config.maxDownloads) {
          const oldest = this.downloadOrder.shift()!;
          oldest.entry.downloads = oldest.entry.downloads.filter((r) => r !== oldest.record);
          if (oldest.record.path) await fsp.rm(oldest.record.path, { force: true }).catch(() => {});
        }
      };
      if (this.pendingDownloadCount >= config.maxDownloads) {
        download.cancel().catch(() => {});
        void remember({
          filename,
          path: undefined,
          sizeBytes: 0,
          error: `Download cancelled: ${config.maxDownloads} downloads (MAX_DOWNLOADS) were already in progress`,
        });
        return;
      }
      const destPath = join(this.tempDir, `${++this.downloadCounter}-${filename}`);
      const save = (async () => {
        try {
          // saveAs() works over a remote CDP connection; download.path()
          // does not. Bounded: saveAs passes kNoTimeout in Playwright, so a
          // never-ending download would otherwise pin its pending slot
          // forever — after MAX_DOWNLOADS of them every later download is
          // cancelled at the cap. On timeout the download is cancelled and
          // the finally below always releases the slot.
          const saveRun = download.saveAs(destPath);
          void saveRun.catch(() => {});
          const SAVE_TIMED_OUT = Symbol("downloadSaveTimedOut");
          let saveTimer!: ReturnType<typeof setTimeout>;
          const saveOutcome = await Promise.race([
            saveRun.then(() => "saved" as const),
            new Promise<typeof SAVE_TIMED_OUT>((resolve) => {
              saveTimer = setTimeout(() => resolve(SAVE_TIMED_OUT), config.navTimeoutMs);
            }),
          ]).finally(() => clearTimeout(saveTimer));
          if (saveOutcome === SAVE_TIMED_OUT) {
            await download.cancel().catch(() => {});
            throw new Error(`Download save timed out after ${config.navTimeoutMs}ms`);
          }
          const { size } = await fsp.stat(destPath);
          const record: DownloadRecord = { filename, path: destPath, sizeBytes: size };
          if (size > config.maxDownloadBytes) {
            // Never returned by download_file — don't let it sit on disk.
            await fsp.rm(destPath, { force: true });
            record.path = undefined;
          }
          await remember(record);
        } catch (err) {
          await fsp.rm(destPath, { force: true }).catch(() => {});
          if (this.closed) return;
          // Failed or canceled mid-save.
          logger.warn({ sessionId: this.id, filename, err: redact(err) }, "download failed");
          await remember({
            filename,
            path: undefined,
            sizeBytes: 0,
            error: "Download failed or was cancelled before it finished",
          });
        }
      })();
      entry.pendingDownloads.add(save);
      this.pendingDownloadCount++;
      void save.finally(() => {
        entry.pendingDownloads.delete(save);
        this.pendingDownloadCount--;
      });
    });
  }

  /** page.goto wrapped so a navigation aborted by the request guard
   * surfaces as a readable error instead of net::ERR_BLOCKED_BY_CLIENT.
   * `timeoutMs` defaults to NAV_TIMEOUT_MS; the crawler passes the time
   * remaining in its budget so a load cannot overrun it by a full
   * navigation timeout. */
  private async gotoGuarded(entry: PageEntry, url: string, waitUntil: WaitUntil, timeoutMs = config.navTimeoutMs) {
    // One deadline for the whole call (retries included): the crawl passes
    // its remaining budget here, and a retry must not spend a second full
    // timeout past it. Each attempt also clears/scopes the blocked record,
    // so a script-initiated blocked navigation from before this attempt
    // cannot be misreported as this call's failure.
    const deadline = Date.now() + timeoutMs;
    const remaining = (): number => Math.max(1, deadline - Date.now());
    for (let attempt = 0; ; attempt++) {
      const attemptStartedAt = Date.now();
      entry.lastBlockedNavigation = undefined;
      const attemptTimeout = remaining();
      try {
        return await entry.page.goto(url, { waitUntil, timeout: attemptTimeout });
      } catch (err) {
        // Read through a helper: the guard assigns this field asynchronously
        // mid-await, which TS's control-flow narrowing can't see.
        const recorded = this.takeLastBlockedNavigation(entry);
        const blocked = recorded !== undefined && recorded.at >= attemptStartedAt ? recorded : undefined;
        const interrupted = err instanceof Error && err.message.includes("interrupted by another navigation");
        if (!blocked && interrupted && attempt === 0) {
          // Something else (a script, a previous failure's error page) was
          // mid-navigation and cancelled this goto. That is not this URL's
          // failure: let the other navigation land, then go again — within
          // the same overall deadline.
          await entry.page.waitForLoadState("domcontentloaded", { timeout: remaining() }).catch(() => {});
          continue;
        }
        // A failed navigation makes Chrome load its error page a moment
        // later. Let that commit now, so it can't cancel the next tool call.
        await entry.page
          .waitForURL((u) => u.protocol === "chrome-error:", {
            waitUntil: "commit",
            timeout: Math.min(1000, remaining()),
          })
          .catch(() => {});
        if (blocked) {
          throw new Error(`Navigation blocked: ${blocked.reason} (at ${blocked.url})`, { cause: err });
        }
        throw err;
      }
    }
  }

  private takeLastBlockedNavigation(entry: PageEntry): { url: string; reason: string; at: number } | undefined {
    const blocked = entry.lastBlockedNavigation;
    entry.lastBlockedNavigation = undefined;
    return blocked;
  }

  /** Wire up all per-page event listeners. `entry` is captured by closure
   * so trailing events fired while a page is closing still land somewhere
   * sane after the tab has been removed from `this.pages`. */
  private attachListeners(p: Page, entry: PageEntry) {
    p.on("close", () => {
      if (entry.page === p) entry.webSockets.closeAll();
      this.onPageClosed(p);
    });
    // Chrome drops the emulated media type on navigation (the emulated
    // *features* survive, and Playwright only reapplies media emulation
    // when a frame session starts), so a tab emulated to print would
    // silently come back as screen while `emulate` still reports print.
    const reapplyMediaEmulation = (): void => {
      const emulation = entry.emulation;
      if (
        emulation.colorScheme === undefined &&
        emulation.media === undefined &&
        emulation.reducedMotion === undefined
      ) {
        return;
      }
      void p
        .emulateMedia({
          colorScheme: emulation.colorScheme ?? null,
          media: emulation.media ?? null,
          reducedMotion: emulation.reducedMotion ?? null,
        })
        .catch(() => {});
    };
    p.on("framenavigated", (frame) => {
      if (frame === p.mainFrame()) {
        entry.seenHostsThisNav.clear();
        reapplyMediaEmulation();
        if (entry.page === p) entry.webSockets.navigated();
      }
      // ANY frame's navigation invalidates the snapshot: refs inside a
      // swapped iframe would otherwise keep resolving (positionally) to
      // different elements in the new document instead of failing stale.
      this.invalidateSnapshot(entry);
    });
    // A reload resets the media type after the frame has committed, so the
    // re-apply at commit alone does not stick: repeat it once the new
    // document has been parsed. (The commit-time re-apply above does not
    // stick on reload; this second one is the one that lands.)
    p.on("domcontentloaded", () => {
      if (!p.isClosed()) reapplyMediaEmulation();
    });
    p.on("request", (request) => {
      const rawPostData = request.postData() ?? undefined;
      const rawUrl = request.url();
      let isMainFrame: boolean | undefined;
      try {
        isMainFrame = request.frame().parentFrame() === null;
      } catch {
        isMainFrame = undefined; // frame unavailable: not evidence either way
      }
      const trafficEntry: TrafficEntry = {
        id: ++entry.counter,
        method: request.method(),
        url: truncateText(rawUrl, MAX_URL_BYTES),
        urlTruncated: Buffer.byteLength(rawUrl, "utf8") > MAX_URL_BYTES,
        resourceType: request.resourceType(),
        requestHeaders: scrubCookieHeaders(request.headers()),
        postData: rawPostData !== undefined ? truncateText(rawPostData, config.maxPostBodyBytes) : undefined,
        // Byte length is what the cap was applied to, so that is what
        // decides truncation (a multi-byte body can exceed the byte cap
        // while fitting the char cap and vice versa).
        postBodyTruncated:
          rawPostData !== undefined && Buffer.byteLength(rawPostData, "utf8") > config.maxPostBodyBytes,
        ...(isMainFrame !== undefined ? { isMainFrame } : {}),
        startedAt: Date.now(),
      };
      entry.byRequest.set(request, trafficEntry);
      pushBounded(entry.traffic, trafficEntry, config.maxTrafficEntries);
      if (isMainFrame && entry.page === p && request.isNavigationRequest()) {
        entry.webSockets.navigationRequested(request);
      }
    });

    p.on("response", async (response) => {
      const trafficEntry = entry.byRequest.get(response.request());
      if (!trafficEntry) return;
      entry.responses.set(trafficEntry, response);
      trafficEntry.status = response.status();
      trafficEntry.statusText = response.statusText();
      try {
        const headers = await response.allHeaders();
        // Cookie attribute metadata for audit_page, taken from the raw
        // headers BEFORE scrubbing: only names/flags are kept (in the
        // entry's WeakMap side-table), the values are discarded here.
        let cookieMetas: CookieMeta[] = [];
        try {
          const arrayHeaders = await response.headersArray();
          // Capped per response (defense in depth beside audit_page's own
          // ingestion cap): a hostile origin setting hundreds of cookies
          // per response must not multiply retained metadata per entry.
          cookieMetas = arrayHeaders
            .filter((h) => h.name.toLowerCase() === "set-cookie")
            .slice(0, 100)
            .map((h) => parseSetCookieHeader(h.value))
            .filter((m): m is CookieMeta => m !== null);
        } catch {
          cookieMetas = [];
        }
        if (cookieMetas.length === 0 && headers["set-cookie"] !== undefined) {
          // Some stacks only expose the combined header; split it back
          // into one cookie per string (Expires commas are not splits).
          cookieMetas = splitSetCookieHeader(headers["set-cookie"])
            .slice(0, 100)
            .map((v) => parseSetCookieHeader(v))
            .filter((m): m is CookieMeta => m !== null);
        }
        if (cookieMetas.length > 0) entry.cookieMeta.set(trafficEntry, cookieMetas);
        trafficEntry.responseHeaders = scrubCookieHeaders(headers);
        trafficEntry.mimeType = headers["content-type"];
        const measured = await measureResponseSize(response, headers);
        trafficEntry.sizeBytes = measured.sizeBytes;
        trafficEntry.encodedSizeBytes = measured.encodedSizeBytes;
        trafficEntry.decodedSizeBytes = measured.decodedSizeBytes;
      } catch {
        /* response can be gone after a redirect/navigation */
      }
      // The entry may have left the log while the awaits above ran
      // (clear_traffic / analyze_traffic reset it, or the entry cap evicted
      // it): a pre-clear completion must not resurrect it or notify waiters
      // with an id get_response_body would then reject as unknown.
      if (!entry.traffic.includes(trafficEntry)) return;
      // Status (and, when the read above succeeded, headers/size) are in:
      // this is the moment a wait_for_response waiter can resolve — mark
      // the entry complete first so the scan path agrees with notify.
      entry.completedResponses.add(trafficEntry);
      for (const waiter of [...entry.trafficWaiters]) waiter.notify(trafficEntry);
    });

    p.on("requestfinished", (request) => {
      const trafficEntry = entry.byRequest.get(request);
      if (!trafficEntry) return;
      const t = request.timing();
      if (t && t.responseEnd >= 0) trafficEntry.timingMs = Math.round(t.responseEnd);
      trafficEntry.finishedAt = Date.now();
    });

    p.on("requestfailed", (request) => {
      entry.webSockets.navigationFailed(request);
      const trafficEntry = entry.byRequest.get(request);
      if (!trafficEntry) return;
      trafficEntry.failure = request.failure()?.errorText ?? "unknown";
      trafficEntry.finishedAt = Date.now();
    });

    const pushConsole = (type: string, text: string) =>
      pushBounded(
        entry.consoleEvents,
        { id: ++entry.consoleCounter, type, text: truncateText(text, MAX_CONSOLE_TEXT_BYTES), ts: Date.now() },
        config.maxConsoleEvents
      );
    p.on("console", (msg) => pushConsole(msg.type(), msg.text()));
    p.on("pageerror", (err) => pushConsole("pageerror", err.message));

    p.on("websocket", (ws) => {
      if (entry.page !== p) return; // a replaced page on its way out
      const log = entry.webSockets;
      const id = log.open(ws.url());
      ws.on("framesent", ({ payload }) => log.message(id, "sent", payload));
      ws.on("framereceived", ({ payload }) => log.message(id, "received", payload));
      ws.on("socketerror", (error) => log.error(id, error));
      ws.on("close", () => log.close(id));
    });

    // Every dialog on every tab (popups and recreated pages included —
    // this is where those pages get their listeners) is answered under
    // the session policy and logged for get_dialogs. The caller's page
    // is blocked inside alert()/confirm()/prompt() until this answers,
    // so it must never throw into the event loop.
    p.on("dialog", (dialog) => {
      void this.handleDialog(dialog, entry);
    });
  }

  /** Answer one JavaScript dialog under the session's current policy and
   * record it in the tab's dialog log. Never throws: the dialog may
   * already be gone by the time this runs. */
  private async handleDialog(dialog: Dialog, entry: PageEntry): Promise<void> {
    try {
      const type = dialog.type();
      const { policy, consumeOnce } = effectiveDialogPolicy(this.dialogPolicy, this.nextDialogPolicy, type);
      if (consumeOnce) this.nextDialogPolicy = undefined;
      const defaultValue = dialog.defaultValue();
      // The text entered into an accepted prompt: the policy's supplied
      // text, or — when the policy supplies none — the dialog's own
      // default, which is what pressing OK on an untouched prompt box
      // enters. (Playwright/Chrome would otherwise enter "".)
      const promptText =
        policy.action === "accept" && type === "prompt" ? (policy.promptText ?? defaultValue) : undefined;
      // Recorded before answering: the answering is what unblocks the
      // page, and a caller that saw the dialog's effect (its title
      // changed, say) must be able to find it in the log immediately.
      pushBounded(
        entry.dialogEvents,
        {
          id: ++entry.dialogCounter,
          type,
          message: truncateText(dialog.message(), MAX_CONSOLE_TEXT_BYTES),
          ...(defaultValue ? { defaultValue: truncateText(defaultValue, MAX_CONSOLE_TEXT_BYTES) } : {}),
          action: policy.action,
          // The LOG stores the same bounded form as message/defaultValue;
          // the full text still goes to dialog.accept() below. (Policy
          // text is schema-capped, but a page-supplied default can be
          // megabytes.)
          ...(promptText !== undefined ? { promptText: truncateText(promptText, MAX_CONSOLE_TEXT_BYTES) } : {}),
          ts: Date.now(),
        },
        MAX_DIALOG_EVENTS
      );
      try {
        if (policy.action === "accept") await dialog.accept(promptText);
        else await dialog.dismiss();
      } catch {
        /* the dialog was already gone — nothing left to answer */
      }
    } catch (err) {
      logger.warn({ sessionId: this.id, err: redact(err) }, "dialog handling failed");
    }
  }

  /** Replace a wedged page with a fresh one in the same tab (the context's
   * cookies survive; the tab keeps its id and its logs). */
  private async recreatePage(entry: PageEntry): Promise<void> {
    const old = entry.page;
    if (this.findEntryByPage(old) !== entry) return; // tab was closed while the wedged call was in flight
    entry.recreating = true; // the wedged page dying now must not take the tab with it
    let swapped = false;
    try {
      const fresh = await this.openPage();
      try {
        await this.guardPage(fresh);
      } catch (err) {
        await fresh.close().catch(() => {});
        throw err;
      }
      if (this.findEntryByPage(old) !== entry) {
        await fresh.close().catch(() => {}); // closed via close_tab meanwhile: nothing to put the page in
        return;
      }
      entry.page = fresh; // from here `old` is no longer a tracked tab, so its close event is a no-op
      swapped = true;
      entry.closePendingWhileRecreating = false; // any pending close was the old page's, now swapped out
      entry.seenHostsThisNav.clear(); // verdicts cached for the old page don't carry over
      entry.webSockets.closeAll(); // the old page's sockets go with it
      // Invalidate NOW, before any await: an unqueued read resolving refs
      // against the fresh page must not pass the old snapshot's checks.
      this.invalidateSnapshot(entry);
      this.attachListeners(fresh, entry);
      // Close the old page before re-applying anything, so its trailing
      // events cannot land in the new tab's logs. Best-effort: the finally
      // retries the close whenever the swap (or tab drop) happened.
      await old.close().catch(() => {});
      // The fresh page starts un-emulated, and its CDP session is a new
      // one: re-apply the tab's overrides so an evaluate-timeout reset
      // does not silently drop them. Best-effort — recovery must not
      // fail because an override would not re-apply.
      entry.emulationCdp = undefined;
      // Geolocation: preserve the granted origin across the swap. The
      // fresh page is about:blank, where applyEmulation would otherwise
      // fall back to a CONTEXT-WIDE grant — silently widening a per-origin
      // grant to every origin in the session. Untrack the old origin and
      // re-grant that same one explicitly during the re-apply.
      const preservedGeoOrigin = entry.geoGrantedOrigin;
      this.untrackGeoGrant(entry);
      if (Object.keys(entry.emulation).length > 0) {
        // Track what actually landed (as emulate() does): a mid-apply
        // failure must not leave entry.emulation claiming fields the fresh
        // page never got — they would silently not be in force until the
        // next successful emulate, and a later reset would clear the
        // wrong subset.
        const appliedFields = new Set<keyof EmulationState>();
        try {
          await this.applyEmulation(entry, entry.emulation, (field) => appliedFields.add(field), preservedGeoOrigin);
        } catch (err) {
          logger.warn(
            { sessionId: this.id, err: redact(err) },
            "could not re-apply emulation after recreating the page"
          );
          const subset: EmulationState = {};
          for (const field of appliedFields) {
            const value = entry.emulation[field];
            if (value !== undefined) {
              (subset as Record<string, unknown>)[field] =
                field === "viewport" || field === "geolocation" ? { ...(value as object) } : value;
            }
          }
          if (entry.emulation.geolocation !== undefined && !appliedFields.has("geolocation")) {
            // The preserved grant was untracked above and never re-landed:
            // release it (revoking when unused) instead of stranding the
            // context permission for an origin nothing reports holding.
            this.forgetGeolocationGrant(entry);
          }
          entry.emulation = subset;
        }
      }
      // Same for network/CPU throttling: it lives on the tab's CDP session,
      // which the fresh page does not have yet.
      if (!isDefaultNetworkConditions(entry.networkConditions)) {
        try {
          await this.applyNetworkConditions(entry, entry.networkConditions);
        } catch (err) {
          logger.warn(
            { sessionId: this.id, err: redact(err) },
            "could not re-apply network conditions after recreating the page"
          );
        }
      }
      this.invalidateSnapshot(entry);
    } finally {
      entry.recreating = false;
      // A tracked page closed while recovery was in flight: either no fresh
      // page was swapped in (open/guard failed; the tracked page is still
      // `old`), or the FRESH page itself closed after the swap (during the
      // old-page close or the override re-apply awaits, whose failures are
      // swallowed above). Replay the deletion onPageClosed deferred either
      // way, so no tab is left pointing at a dead page. Synchronous, so no
      // close event can interleave between clearing `recreating` and this
      // check; a close event arriving later takes the normal path.
      if (entry.closePendingWhileRecreating) {
        entry.closePendingWhileRecreating = false;
        const tabId = this.findTabIdByPage(entry.page) ?? this.findTabIdByPage(old);
        if (tabId !== undefined && this.pages.get(tabId) === entry && entry.page.isClosed()) {
          this.pages.delete(tabId);
          if (this.activeTabId === tabId) {
            this.activeTabId = this.pages.keys().next().value ?? "";
          }
          // Replay onPageClosed's full cleanup, geolocation included:
          // deleting the tab without untracking its grant would strand
          // the origin (and its permission) for the session's life.
          this.failTrafficWaiters(entry, new Error("Tab closed while waiting for a response"));
          this.forgetGeolocationGrant(entry);
        }
      }
      // The old page is closed whenever it was swapped out or its tab was
      // dropped — including when the try block threw after the swap, which
      // previously skipped this close and orphaned the wedged page (open,
      // untracked, unreachable). When nothing swapped and the tab still
      // tracks `old`, it stays as the fallback: tracked, not orphaned.
      if (swapped || this.findEntryByPage(old) !== entry) {
        await old.close().catch(() => {});
      }
    }
  }

  // -------------------------------------------------------------------
  // Navigation
  // -------------------------------------------------------------------

  // Navigation invalidates the snapshot whether it succeeds or not: a goto
  // that fails after committing (or lands on Chrome's error page) has
  // still replaced the document the refs pointed into.
  navigate(url: string, waitUntil: WaitUntil = "domcontentloaded", signal?: AbortSignal) {
    // The tab is fixed before the first await: the active tab may change
    // while the URL is being checked.
    return this.navigateOn(this.active(), url, waitUntil, signal);
  }

  private async navigateOn(entry: PageEntry, url: string, waitUntil: WaitUntil, signal?: AbortSignal) {
    await assertUrlAllowed(url);
    return this.mutate(
      entry,
      async () => {
        try {
          const resp = await this.gotoGuarded(entry, url, waitUntil);
          return { ok: true, url: entry.page.url(), status: resp?.status() ?? null };
        } finally {
          this.invalidateSnapshot(entry);
        }
      },
      signal
    );
  }

  private historyStep(step: (page: Page) => Promise<Response | null>, name: string, signal?: AbortSignal) {
    const entry = this.active();
    const pageAtEnqueue = entry.page;
    return this.mutate(
      entry,
      async () => {
        if (entry.page !== pageAtEnqueue) {
          throw new Error(`Tab was reset while this ${name} was queued — re-run it on the new page`);
        }
        const from = entry.page.url();
        // Traversal detection needs the history index, not response/URL
        // equality: a back/forward between two entries with the SAME URL
        // (an SPA pushState over an earlier entry with that URL) traverses
        // (popstate, index moves) with resp === null and landed === from.
        let cdp: CDPSession | undefined;
        let indexBefore: number | undefined;
        try {
          // The tab's long-lived CDP session, never a temporary one: Chrome
          // resets a tab's emulated media type whenever a DevTools session
          // detaches, so a session opened and closed here would silently
          // undo `emulate { media: "print" }` on every history step.
          // Bounded like every other CDP send in this file: session
          // creation has no timeout option, so race it at this call site;
          // a non-settling send inside mutate() would otherwise wedge the
          // tab's whole mutation queue. (The underlying creation, if it
          // later settles, still lands on the entry's long-lived session.)
          let sessionTimer!: ReturnType<typeof setTimeout>;
          try {
            cdp = await Promise.race([
              this.emulationCdpSession(entry),
              new Promise<never>((_resolve, reject) => {
                sessionTimer = setTimeout(
                  () => reject(new Error(`CDP session creation timed out after ${config.navTimeoutMs}ms`)),
                  config.navTimeoutMs
                );
              }),
            ]);
          } finally {
            clearTimeout(sessionTimer);
          }
          indexBefore = (await cdp.send("Page.getNavigationHistory", undefined, { timeout: config.navTimeoutMs }))
            .currentIndex;
        } catch {
          cdp = undefined;
          indexBefore = undefined;
        }
        try {
          const resp = await step(entry.page);
          // History can restore a document without any network request (the
          // back/forward cache), which no request guard would see — so where
          // the tab landed is checked directly.
          const landed = entry.page.url();
          if (guardEnabled() && /^https?:/i.test(landed)) {
            const reason = await checkUrlAllowed(landed);
            if (reason) {
              metrics.ssrfBlocks.inc();
              await entry.page.goto("about:blank").catch(() => {});
              throw new Error(`Navigation blocked: ${reason} (at ${landed})`);
            }
          }
          let navigated = resp !== null || landed !== from;
          if (cdp !== undefined && indexBefore !== undefined) {
            try {
              const indexAfter = (
                await cdp.send("Page.getNavigationHistory", undefined, {
                  timeout: config.navTimeoutMs,
                })
              ).currentIndex;
              if (indexAfter !== indexBefore) navigated = true;
            } catch {
              /* keep the response/URL heuristic */
            }
          }
          // `navigated` is false when there was nowhere to go (start or end
          // of history), which would otherwise look like success.
          return { ok: true, url: landed, status: resp?.status() ?? null, navigated };
        } finally {
          this.invalidateSnapshot(entry);
        }
      },
      signal
    );
  }

  back(signal?: AbortSignal) {
    return this.historyStep((page) => page.goBack({ timeout: config.navTimeoutMs }), "back", signal);
  }

  forward(signal?: AbortSignal) {
    return this.historyStep((page) => page.goForward({ timeout: config.navTimeoutMs }), "forward", signal);
  }

  reload(signal?: AbortSignal) {
    return this.historyStep((page) => page.reload({ timeout: config.navTimeoutMs }), "reload", signal);
  }

  // -------------------------------------------------------------------
  // CSS-selector tools
  // -------------------------------------------------------------------

  click(selector: string, timeoutMs: number, signal?: AbortSignal) {
    const entry = this.active();
    const pageAtEnqueue = entry.page;
    return this.mutate(
      entry,
      async () => {
        if (entry.page !== pageAtEnqueue) {
          throw new Error("Tab was reset while this click was queued — re-run it on the new page");
        }
        try {
          await entry.page.locator(selector).first().click({ timeout: timeoutMs });
        } finally {
          this.invalidateSnapshot(entry);
        }
        return { ok: true, url: entry.page.url() };
      },
      signal
    );
  }

  async waitForSelector(selector: string, timeoutMs: number, signal?: AbortSignal) {
    await this.withAbort(
      this.active().page.waitForSelector(selector, { timeout: timeoutMs }),
      signal,
      "wait_for_selector"
    );
    return { ok: true };
  }

  // -------------------------------------------------------------------
  // Tabs
  // -------------------------------------------------------------------

  /** Open a new tab, optionally navigating it, and make it active. If the
   * navigation fails the tab is closed again and the previous tab stays
   * active — the caller never learned its id, so it could only leak. */
  async newTab(url?: string, signal?: AbortSignal): Promise<{ ok: true; tabId: string; url: string }> {
    if (signal?.aborted) throw new Error("Cancelled by the client (new_tab)");
    if (url !== undefined) await assertUrlAllowed(url); // before a tab is spent on it
    // pendingOwnPages counts tabs other concurrent calls are still opening.
    if (this.pages.size + this.pendingOwnPages >= config.maxTabs) {
      throw new Error(`Session is at MAX_TABS (${config.maxTabs}) — close a tab first`);
    }
    const page = await this.openPage();
    const previousTabId = this.activeTabId;
    let tabId: string | undefined;
    try {
      if (signal?.aborted) throw new Error("Cancelled by the client (new_tab)");
      await this.guardPage(page);
      // Re-checked: a popup may have taken the last slot while this page
      // was being opened.
      if (this.pages.size >= config.maxTabs) {
        throw new Error(`Session is at MAX_TABS (${config.maxTabs}) — close a tab first`);
      }
      tabId = this.registerPage(page);
      this.activeTabId = tabId;
      if (url !== undefined) await this.navigateOn(this.tab(tabId), url, "domcontentloaded", signal);
      return { ok: true, tabId, url: page.url() };
    } catch (err) {
      if (tabId !== undefined) {
        // Mirror closeTab/onPageClosed BEFORE deleting the entry (after
        // deletion onPageClosed early-returns and both cleanups are
        // skipped): a concurrent emulate may have granted this tab a
        // geolocation origin, and a waiter may be parked on it.
        const failedEntry = this.pages.get(tabId);
        if (failedEntry !== undefined) {
          failedEntry.tabClosing = true;
          this.failTrafficWaiters(failedEntry, new Error("Tab closed while waiting for a response"));
          this.forgetGeolocationGrant(failedEntry);
        }
        this.pages.delete(tabId);
      }
      if (!this.pages.has(this.activeTabId)) {
        this.activeTabId = this.pages.has(previousTabId) ? previousTabId : (this.pages.keys().next().value ?? "");
      }
      await page.close().catch(() => {});
      throw err;
    }
  }

  /** page.title() bounded: Playwright passes kNoTimeout for title(), so on
   * a busy-looping page the await never settles — and list_tabs is the
   * recovery tool for finding that wedged tab. A timeout reads as "". */
  private async boundedTitle(entry: PageEntry): Promise<string> {
    let timer!: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        entry.page.title().catch(() => ""),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve(""), 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async listTabs(): Promise<{ tabId: string; url: string; title: string; active: boolean }[]> {
    // Captured once, synchronously: evaluating `active` per entry after its
    // title await lets a mid-list switch_tab produce two (or zero) actives.
    const activeTabId = this.activeTabId;
    return Promise.all(
      [...this.pages.entries()].map(async ([tabId, entry]) => ({
        tabId,
        url: truncateText(entry.page.url(), MAX_URL_BYTES),
        title: truncateText(await this.boundedTitle(entry), MAX_TITLE_BYTES),
        active: tabId === activeTabId,
      }))
    );
  }

  switchTab(tabId: string): { ok: true; tabId: string } {
    this.tab(tabId);
    this.activeTabId = tabId;
    return { ok: true, tabId };
  }

  async closeTab(tabId: string): Promise<{ ok: true; activeTabId: string }> {
    const entry = this.tab(tabId);
    if (this.pages.size <= 1) {
      throw new Error("Cannot close the last remaining tab");
    }
    // Marked closing FIRST: mutations queued behind a wedged op on this
    // tab reject cleanly at execution instead of running against the
    // closed page object (close itself stays unqueued — it must return
    // promptly even while another op is wedged on the tab).
    entry.tabClosing = true;
    this.pages.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.pages.keys().next().value ?? "";
    }
    this.failTrafficWaiters(entry, new Error("Tab closed while waiting for a response"));
    if (entry.geoGrantedOrigin !== undefined) {
      this.forgetGeolocationGrant(entry);
      await this.clearGeolocationPermissionsIfUnused();
    }
    await entry.page.close().catch(() => {});
    return { ok: true, activeTabId: this.activeTabId };
  }

  // -------------------------------------------------------------------
  // Accessibility snapshot + ref-driven interaction. Every method that can
  // change the page calls invalidateSnapshot() before returning; refs must
  // come from a fresh snapshot() call after that.
  // -------------------------------------------------------------------

  /** Take a fresh accessibility snapshot of the active tab and record the
   * refs it issued. The text is Playwright's own, capped at
   * MAX_RESPONSE_BYTES. With `diff: true` and a previous snapshot of this
   * tab at the same URL, only what changed is returned (see
   * diffSnapshotTexts in insight.ts); every snapshot — diff or full —
   * becomes the baseline for the next diff, and refs are always the new
   * snapshot's. Falls back to the full text when there is no previous
   * snapshot, the URL changed, the diff machinery declines a huge input,
   * or the diff would not actually be smaller. */
  async snapshot(opts: { diff?: boolean } = {}, signal?: AbortSignal): Promise<string> {
    const entry = this.active();
    // Serialized per tab: two concurrent snapshots must not both publish
    // out of order (the later-resolving older capture overwriting refs the
    // earlier call already returned). Only snapshots queue behind each
    // other here, never behind mutations.
    const run = entry.snapshotQueue.then(() => this.snapshotInner(entry, opts, signal));
    entry.snapshotQueue = run.catch(() => {});
    return run;
  }

  private async snapshotInner(entry: PageEntry, opts: { diff?: boolean }, signal?: AbortSignal): Promise<string> {
    // If the page changes while the snapshot is being taken, its refs are
    // already stale: take it again rather than hand back unusable refs.
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new Error("Cancelled by the client (snapshot)");
      const generation = entry.snapshotGeneration;
      // Bounded like every other page read: Playwright applies no default
      // timeout to ariaSnapshot, so on a wedged page the await would
      // never settle (and the per-tab snapshot queue behind it with it).
      // Read-only, so a timeout leaves the page untouched for recovery.
      const text = await this.withAbort(
        this.racePageTimeout(entry, entry.page.ariaSnapshot({ mode: "ai" }), config.navTimeoutMs, "snapshot", false),
        signal,
        "snapshot"
      );
      if (entry.snapshotGeneration === generation) {
        entry.refs = parseSnapshotRefs(text);
        entry.snapshotStale = false;
        // Publishing bumps the generation: ref operations stamp the
        // generation of the snapshot they validated against, so a newer
        // snapshot's token set cannot resurrect an older queued op.
        entry.snapshotGeneration++;
        const fullText = truncateText(text, config.maxResponseBytes);
        // A diff over TRUNCATED texts can falsely report "0 added,
        // 0 removed" when the change lies beyond the cut, so truncation
        // on either side declines the diff (full text fallback).
        const truncatedNow = Buffer.byteLength(text, "utf8") > config.maxResponseBytes;
        const currentUrl = entry.page.url();
        const previous = entry.previousSnapshot;
        entry.previousSnapshot = { url: currentUrl, text: fullText, truncated: truncatedNow };
        if (
          opts.diff === true &&
          previous !== undefined &&
          previous.url === currentUrl &&
          !previous.truncated &&
          !truncatedNow
        ) {
          const diff = diffSnapshotTexts(previous.text, fullText);
          if (diff !== null && Buffer.byteLength(diff, "utf8") < Buffer.byteLength(fullText, "utf8")) {
            return truncateText(diff, config.maxResponseBytes);
          }
        }
        return fullText;
      }
      if (attempt >= 2) throw new Error("The page kept changing while it was being snapshotted — try again");
    }
  }

  /** Validate a ref against a tab's most recent snapshot(). Throws if the
   * snapshot is stale (the page was mutated since) or the ref was never
   * issued. Membership in the issued set also guarantees the ref is a
   * plain token, never caller-controlled selector syntax. */
  private checkedRef(ref: string, entry: PageEntry = this.active(), generation?: number): string {
    if (entry.snapshotStale || (generation !== undefined && generation !== entry.snapshotGeneration)) {
      throw new Error("Snapshot is stale — call `snapshot` again before using refs");
    }
    if (!entry.refs.has(ref)) {
      throw new Error(`Unknown ref: ${ref} — not in the latest snapshot, call snapshot again`);
    }
    return ref;
  }

  private resolveRef(ref: string, entry: PageEntry = this.active(), generation?: number): Locator {
    return entry.page.locator(`aria-ref=${this.checkedRef(ref, entry, generation)}`);
  }

  private invalidateSnapshot(entry: PageEntry): void {
    entry.snapshotStale = true;
    entry.snapshotGeneration++;
    entry.refs = new Set();
  }

  /**
   * Run an action against a ref, queued behind the tab's other mutations.
   * The ref is resolved only once its turn comes, so a second call made
   * from the same (by then stale) snapshot is rejected rather than run.
   * Unless `keepSnapshot`, the snapshot is invalidated afterwards — also
   * when the action fails, since it may have half-happened.
   */
  private withRef<T>(
    ref: string,
    action: (locator: Locator, page: Page, entry: PageEntry) => Promise<T>,
    keepSnapshot = false,
    signal?: AbortSignal
  ): Promise<T> {
    const entry = this.active();
    // Stamp the snapshot generation NOW: if this op queues behind a
    // mutation that invalidates, and a fresh snapshot meanwhile republishes
    // the same positional tokens for different elements, the in-queue check
    // must reject instead of acting on the resurrected token set.
    const generation = entry.snapshotGeneration;
    return this.mutate(
      entry,
      async () => {
        const locator = this.resolveRef(ref, entry, generation);
        try {
          return await action(locator, entry.page, entry);
        } finally {
          if (!keepSnapshot) this.invalidateSnapshot(entry);
        }
      },
      signal
    );
  }

  async clickRef(ref: string, timeoutMs: number, signal?: AbortSignal) {
    const url = await this.withRef(
      ref,
      async (locator, page) => {
        await locator.click({ timeout: timeoutMs });
        return page.url();
      },
      false,
      signal
    );
    return { ok: true, url };
  }

  /** One keyboard dispatch bounded by racePageTimeout: Playwright's
   * keyboard API passes kNoTimeout, so on a busy-looping page the CDP ack
   * never arrives and — inside mutate() — the tab's whole queue would hang
   * forever. On timeout the tab is recreated, like evaluate. */
  private async keyboardBounded(
    entry: PageEntry,
    run: Promise<void>,
    what: string,
    timeoutMs: number = config.navTimeoutMs
  ): Promise<void> {
    await this.racePageTimeout(entry, run, timeoutMs, what, true);
  }

  /** `ref` omitted types at whatever element currently has focus. */
  async typeText(
    ref: string | undefined,
    text: string,
    opts: { clear?: boolean; pressEnter?: boolean },
    timeoutMs: number,
    signal?: AbortSignal
  ) {
    if (ref !== undefined) {
      const url = await this.withRef(
        ref,
        async (locator, page, entry) => {
          if (opts.clear) await locator.fill("", { timeout: timeoutMs });
          await locator.pressSequentially(text, { timeout: timeoutMs });
          // The ref path's timeoutMs governs the whole call, Enter included.
          if (opts.pressEnter)
            await this.keyboardBounded(entry, page.keyboard.press("Enter"), "type (Enter)", timeoutMs);
          return page.url();
        },
        false,
        signal
      );
      return { ok: true, url };
    }
    const entry = this.active();
    const pageAtEnqueue = entry.page;
    return this.mutate(
      entry,
      async () => {
        if (entry.page !== pageAtEnqueue) {
          throw new Error("Tab was reset while this type was queued — re-run it on the new page");
        }
        try {
          if (opts.clear) {
            await this.keyboardBounded(entry, entry.page.keyboard.press("ControlOrMeta+A"), "type (select all)");
            await this.keyboardBounded(entry, entry.page.keyboard.press("Backspace"), "type (clear)");
          }
          await this.keyboardBounded(entry, entry.page.keyboard.type(text), "type");
          if (opts.pressEnter) await this.keyboardBounded(entry, entry.page.keyboard.press("Enter"), "type (Enter)");
        } finally {
          this.invalidateSnapshot(entry);
        }
        return { ok: true, url: entry.page.url() };
      },
      signal
    );
  }

  async fillRef(ref: string, value: string, timeoutMs: number, signal?: AbortSignal) {
    await this.withRef(ref, (locator) => locator.fill(value, { timeout: timeoutMs }), false, signal);
    return { ok: true };
  }

  /**
   * Fill many fields from one snapshot in a single queued mutation, then
   * optionally click a submit ref. Every ref is validated against the
   * current snapshot before anything is touched (and again inside the
   * queue, before the first field, in case the snapshot went stale while
   * queued), so a bad ref fails without half-filling. Each field is set
   * according to the element it actually is — checkbox/radio via
   * setChecked (boolean values only), select via selectOption, everything
   * else fillable via fill — determined in-page by a fixed function. On a
   * per-field failure the call stops and names the field and how many
   * were already filled. Once validation has passed the snapshot is
   * invalidated afterwards either way, like every other mutation; a call
   * rejected by revalidation before any field is touched leaves a
   * concurrently-issued snapshot intact.
   */
  async fillForm(
    fields: { ref: string; value: string | boolean | string[] }[],
    opts: { submitRef?: string; timeoutMs: number; signal?: AbortSignal }
  ) {
    const entry = this.active();
    const describeValue = (value: string | boolean | string[]) =>
      Array.isArray(value) ? "an array" : `a ${typeof value}`;

    // Validate before touching anything: an unknown ref (or a stale
    // snapshot) fails the whole call with no field changed. The snapshot
    // generation is stamped here and required again in-queue: refs are
    // positional tokens, so a newer snapshot republishing the same tokens
    // for different elements must not resurrect this call against them.
    const generation = entry.snapshotGeneration;
    for (const field of fields) this.checkedRef(field.ref, entry, generation);
    if (opts.submitRef !== undefined) this.checkedRef(opts.submitRef, entry, generation);

    return this.mutate(
      entry,
      async () => {
        let filled = 0;
        // Only invalidate once validation has passed and touching fields has
        // begun: a revalidation failure here must preserve a snapshot a
        // concurrent read issued while this call queued (the fresh refs are
        // valid; this call simply no longer matches them).
        let validated = false;
        try {
          // Re-validate inside the queue, still before the first field:
          // another mutation may have invalidated the snapshot while this
          // call waited its turn.
          for (const field of fields) this.checkedRef(field.ref, entry, generation);
          if (opts.submitRef !== undefined) this.checkedRef(opts.submitRef, entry, generation);
          validated = true;

          for (let i = 0; i < fields.length; i++) {
            // The client signal is checked at every field (and again before
            // submit): mutate() checks it once at execution start, which
            // alone would let a long form keep filling — and then submit —
            // after the caller cancelled.
            if (opts.signal?.aborted) throw new Error("Cancelled by the client (fill_form)");
            const field = fields[i];
            try {
              const locator = this.resolveRef(field.ref, entry, generation);
              // Fixed in-page kind check (caller data arrives only as the
              // value applied afterwards, never as script source). Bounded
              // by an abort signal at the field timeout: Playwright applies
              // no default timeout to evaluate(), so on a busy main thread
              // this await — inside the tab's mutation queue — would
              // otherwise hang every later mutation on the tab forever.
              const kind: string = await locator.evaluate(
                (element) => {
                  const el = element as unknown as HTMLInputElement;
                  if (el.tagName === "SELECT") return "select";
                  if (el.tagName === "TEXTAREA") return "text";
                  if (el.tagName === "INPUT") {
                    const type = el.type.toLowerCase();
                    if (type === "checkbox" || type === "radio") return type;
                    // Only Playwright-fillable input types are "text";
                    // range/color/hidden/button/submit/image/file are not.
                    const fillable = [
                      "text",
                      "search",
                      "url",
                      "tel",
                      "email",
                      "password",
                      "number",
                      "date",
                      "month",
                      "week",
                      "time",
                      "datetime-local",
                    ];
                    return fillable.includes(type) ? "text" : "other";
                  }
                  // isContentEditable already reflects contenteditable="false".
                  if (el.isContentEditable) return "text";
                  return "other";
                },
                undefined,
                {
                  signal:
                    opts.signal !== undefined && typeof AbortSignal.any === "function"
                      ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)])
                      : AbortSignal.timeout(opts.timeoutMs),
                }
              );
              if (kind === "checkbox" || kind === "radio") {
                if (typeof field.value !== "boolean") {
                  throw new Error(
                    `field ${i} (ref=${field.ref}) is a ${kind} and needs a boolean value, got ${describeValue(field.value)}`
                  );
                }
                await locator.setChecked(field.value, { timeout: opts.timeoutMs });
              } else if (kind === "select") {
                if (typeof field.value === "boolean") {
                  throw new Error(
                    `field ${i} (ref=${field.ref}) is a <select> and needs a string or string[] value, got ${describeValue(field.value)}`
                  );
                }
                const values = Array.isArray(field.value) ? field.value : [field.value];
                await locator.selectOption(values, { timeout: opts.timeoutMs });
              } else if (kind === "text") {
                if (typeof field.value !== "string") {
                  throw new Error(
                    `field ${i} (ref=${field.ref}) is a text field and needs a string value, got ${describeValue(field.value)}`
                  );
                }
                await locator.fill(field.value, { timeout: opts.timeoutMs });
              } else {
                throw new Error(`field ${i} (ref=${field.ref}) is not a fillable form field (element kind: ${kind})`);
              }
            } catch (err) {
              const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
              throw new Error(
                `fill_form: field ${i} (ref=${field.ref}) failed after ${filled} field(s) were filled: ${detail}`,
                { cause: err }
              );
            }
            filled++;
          }

          if (opts.signal?.aborted) throw new Error("Cancelled by the client (fill_form)");
          let submitted = false;
          if (opts.submitRef !== undefined) {
            try {
              await this.resolveRef(opts.submitRef, entry, generation).click({ timeout: opts.timeoutMs });
              submitted = true;
            } catch (err) {
              const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
              throw new Error(
                `fill_form: submitRef ${opts.submitRef} failed after ${filled} field(s) were filled: ${detail}`,
                { cause: err }
              );
            }
          }
          return { ok: true, filled, submitted, url: entry.page.url() };
        } finally {
          if (validated) this.invalidateSnapshot(entry);
        }
      },
      opts.signal
    );
  }

  /** Hovering changes no document state, so the snapshot's refs stay
   * usable — hover a menu, then click an item from the same snapshot. */
  async hoverRef(ref: string, timeoutMs: number, signal?: AbortSignal) {
    await this.withRef(ref, (locator) => locator.hover({ timeout: timeoutMs }), true, signal);
    return { ok: true };
  }

  async selectOption(ref: string, values: string[], timeoutMs: number, signal?: AbortSignal) {
    const selected = await this.withRef(
      ref,
      (locator) => locator.selectOption(values, { timeout: timeoutMs }),
      false,
      signal
    );
    return { ok: true, selected };
  }

  pressKey(key: string, signal?: AbortSignal) {
    const entry = this.active();
    const pageAtEnqueue = entry.page;
    return this.mutate(
      entry,
      async () => {
        if (entry.page !== pageAtEnqueue) {
          throw new Error("Tab was reset while this press_key was queued — re-run it on the new page");
        }
        try {
          await this.keyboardBounded(entry, entry.page.keyboard.press(key), "press_key");
        } finally {
          this.invalidateSnapshot(entry);
        }
        return { ok: true, url: entry.page.url() };
      },
      signal
    );
  }

  dragRef(fromRef: string, toRef: string, timeoutMs: number, signal?: AbortSignal) {
    // Both refs belong to the tab the drag was queued on, whatever tab is
    // active by the time it runs. Both locators are resolved BEFORE the
    // try whose finally invalidates: an unknown toRef must preserve the
    // snapshot like every other ref tool's unknown-ref failure, not burn
    // it for a drag that never started.
    const entry = this.active();
    const generation = entry.snapshotGeneration;
    return this.mutate(
      entry,
      async () => {
        const from = this.resolveRef(fromRef, entry, generation);
        const to = this.resolveRef(toRef, entry, generation);
        try {
          await from.dragTo(to, { timeout: timeoutMs });
        } finally {
          this.invalidateSnapshot(entry);
        }
        return { ok: true };
      },
      signal
    );
  }

  async waitForRef(
    ref: string,
    state: "attached" | "visible" | "hidden" | "detached",
    timeoutMs: number,
    signal?: AbortSignal
  ) {
    await this.withAbort(this.resolveRef(ref).waitFor({ state, timeout: timeoutMs }), signal, "wait_for_ref");
    return { ok: true };
  }

  async waitForText(text: string, timeoutMs: number, signal?: AbortSignal) {
    await this.withAbort(
      this.active().page.getByText(text).first().waitFor({ state: "visible", timeout: timeoutMs }),
      signal,
      "wait_for_text"
    );
    return { ok: true };
  }

  async waitForLoadState(state: WaitUntil, timeoutMs: number, signal?: AbortSignal) {
    await this.withAbort(
      this.active().page.waitForLoadState(state, { timeout: timeoutMs }),
      signal,
      "wait_for_load_state"
    );
    return { ok: true };
  }

  /**
   * Scroll the active tab: a ref'd element into view, to the top/bottom,
   * or by a pixel delta. Queued like every other mutation, but the
   * snapshot is deliberately NOT invalidated (the hover_ref precedent):
   * scrolling changes no document structure, so refs keep resolving to
   * the same elements. Content a scroll lazy-loads has no ref until the
   * next snapshot, which is exactly what the caller takes next.
   */
  scroll(args: ScrollArgs, signal?: AbortSignal) {
    const entry = this.active();
    const mode = scrollMode(args);
    const pageAtEnqueue = entry.page;
    // Stamp the snapshot generation now (like withRef/dragRef): if this
    // scroll queues behind an invalidating mutation and a fresh snapshot
    // republishes the same tokens for different elements, the in-queue
    // check must reject stale instead of scrolling to the new element.
    const generation = entry.snapshotGeneration;
    return this.mutate(
      entry,
      async () => {
        if (entry.page !== pageAtEnqueue) {
          throw new Error("Tab was reset while this scroll was queued — re-run it on the new page");
        }
        if (mode === "ref") {
          // Bounded like scroll's other branches evaluated on the page:
          // evalTimeoutMs with a tab reset on timeout (a mutating call),
          // not an unbounded Playwright wait on a wedged page. The inner
          // Playwright timeout uses the SAME budget as the outer race —
          // with different budgets, whichever fired first silently
          // decided between a raw Playwright timeout (page intact) and a
          // tab reset, flipping with the NAV/EVAL timeout configuration.
          await this.racePageTimeout(
            entry,
            this.resolveRef(args.ref as string, entry, generation).scrollIntoViewIfNeeded({
              timeout: config.evalTimeoutMs,
            }),
            config.evalTimeoutMs,
            "scroll",
            true
          );
        } else if (mode === "to") {
          const to = args.to as "top" | "bottom";
          await this.racePageTimeout(
            entry,
            entry.page.evaluate((target: "top" | "bottom") => {
              // behavior:"instant": a CSS `scroll-behavior:smooth` page
              // would otherwise only START an animation, and the metrics
              // read below would report the pre-animation position.
              if (target === "top") window.scrollTo({ top: 0, behavior: "instant" });
              else window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
            }, to),
            config.evalTimeoutMs,
            "scroll",
            true
          );
        } else {
          await this.racePageTimeout(
            entry,
            entry.page.evaluate(
              (delta: { deltaX?: number; deltaY?: number }) =>
                window.scrollBy({ left: delta.deltaX ?? 0, top: delta.deltaY ?? 0, behavior: "instant" }),
              { deltaX: args.deltaX, deltaY: args.deltaY }
            ),
            config.evalTimeoutMs,
            "scroll",
            true
          );
        }
        const metrics = await this.racePageTimeout(
          entry,
          entry.page.evaluate(() => {
            const el = document.scrollingElement ?? document.documentElement;
            return {
              scrollX: window.scrollX,
              scrollY: window.scrollY,
              scrollHeight: el.scrollHeight,
              viewportHeight: window.innerHeight,
            };
          }),
          config.evalTimeoutMs,
          "scroll",
          true
        );
        return {
          ok: true,
          ...metrics,
          atBottom: isAtBottom(metrics.scrollY, metrics.viewportHeight, metrics.scrollHeight),
        };
      },
      signal
    );
  }

  /**
   * Structured extraction from the active tab: every element matching
   * `selector`, with bounded text and the requested attributes. Read-only
   * and ref-free — it goes through the locator's evaluateAll with a fixed
   * page-side function (caller data arrives only as its argument), and
   * the slicing happens in the page so a selector matching thousands of
   * elements still returns just `limit` of them. Does not invalidate
   * snapshot refs.
   */
  async queryElements(selector: string, opts: { attributes?: string[]; limit: number }, signal?: AbortSignal) {
    const entry = this.active();
    const raw = await this.withAbort(
      this.racePageTimeout(
        entry,
        entry.page.locator(selector).evaluateAll(
          (elements, args) => {
            const wanted = args.attributes;
            // Work budget for layout-aware innerText, which computes an
            // element's FULL subtree text before any slicing: 500 nested
            // divs wrapping 1MB would otherwise mean computing that 1MB
            // 500 times. The budget is charged per NODE VISITED (descendant
            // element count for innerText, popped nodes for the bounded
            // walk), not per output character: a subtree of tens of
            // thousands of EMPTY elements costs full traversal while
            // producing "" text, which a text-length charge would never
            // see. Once the budget is spent, later elements use the
            // bounded walk, which itself stops when the budget runs out
            // instead of traversing the whole subtree.
            let nodeBudget = 200000;
            const blockTags = new Set([
              "ADDRESS",
              "ARTICLE",
              "ASIDE",
              "BLOCKQUOTE",
              "DD",
              "DIV",
              "DL",
              "DT",
              "FIELDSET",
              "FIGCAPTION",
              "FIGURE",
              "FOOTER",
              "FORM",
              "H1",
              "H2",
              "H3",
              "H4",
              "H5",
              "H6",
              "HEADER",
              "HR",
              "LI",
              "MAIN",
              "NAV",
              "OL",
              "P",
              "PRE",
              "SECTION",
              "TABLE",
              "TD",
              "TH",
              "TR",
              "UL",
            ]);
            const boundedText = (root: Element, cap: number): string => {
              // The fallback must still approximate innerText: text under a
              // display:none ancestor, or under visibility:hidden, is not
              // rendered text. display:none propagates forcefully to
              // descendants; visibility is re-read per element (a child may
              // override a hidden parent back to visible, which its own
              // computed style already reflects).
              const rootStyle = window.getComputedStyle(root as HTMLElement);
              if (rootStyle.display === "none") return "";
              let out = "";
              const stack: { node: Node; displayNone: boolean; textHidden: boolean }[] = [...root.childNodes]
                .reverse()
                .map((node) => ({
                  node,
                  displayNone: false,
                  textHidden: rootStyle.visibility === "hidden" || rootStyle.visibility === "collapse",
                }));
              while (stack.length > 0 && out.length < cap && nodeBudget > 0) {
                nodeBudget--;
                const { node, displayNone, textHidden } = stack.pop() as {
                  node: Node;
                  displayNone: boolean;
                  textHidden: boolean;
                };
                if (node.nodeType === 3) {
                  if (!textHidden && !displayNone) out += node.textContent ?? "";
                } else if (node.nodeType === 1) {
                  const el = node as Element;
                  if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "TEMPLATE") continue;
                  const style = window.getComputedStyle(el as HTMLElement);
                  const elDisplayNone = displayNone || style.display === "none";
                  const elTextHidden =
                    elDisplayNone || style.visibility === "hidden" || style.visibility === "collapse";
                  if (!elTextHidden && (el.tagName === "BR" || blockTags.has(el.tagName))) out += " ";
                  const children = [...el.childNodes].reverse();
                  for (const child of children)
                    stack.push({ node: child, displayNone: elDisplayNone, textHidden: elTextHidden });
                }
              }
              return out.slice(0, cap);
            };
            return {
              total: elements.length,
              elements: elements.slice(0, args.limit).map((el) => {
                const attributes: Record<string, string> = {};
                for (const name of wanted) {
                  const value = el.getAttribute(name);
                  // Bounded in the page; shapeQueriedElement caps again.
                  // defineProperty so a "__proto__" attribute name is data.
                  if (value !== null)
                    Object.defineProperty(attributes, name, {
                      value: value.slice(0, 2000),
                      enumerable: true,
                      configurable: true,
                      writable: true,
                    });
                }
                const style = window.getComputedStyle(el);
                const href = (el as { href?: unknown }).href;
                const src = (el as { src?: unknown }).src;
                let text: string;
                // Descendant ELEMENT count is the layout-free proxy for the
                // traversal innerText is about to do (counting it is a
                // native scan, far cheaper than a layout-aware text walk).
                const descendantCount = el.querySelectorAll("*").length;
                if (nodeBudget > 0 && descendantCount <= nodeBudget) {
                  nodeBudget -= descendantCount;
                  const full = (el as HTMLElement).innerText ?? el.textContent ?? "";
                  text = full.slice(0, 5000);
                } else {
                  text = boundedText(el, 5000);
                }
                return {
                  tag: el.tagName.toLowerCase(),
                  // innerText is layout-aware; sliced here only to bound what
                  // crosses back — the 500-char normalized cap is applied
                  // when shaping.
                  text,
                  visible: style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0,
                  attributes,
                  ...(typeof href === "string" && href ? { href: href.slice(0, 8192) } : {}),
                  ...(typeof src === "string" && src ? { src: src.slice(0, 8192) } : {}),
                };
              }),
            };
          },
          { attributes: opts.attributes ?? [], limit: opts.limit }
        ),
        config.navTimeoutMs,
        "query_elements",
        false
      ),
      signal,
      "query_elements"
    );
    const elements = (raw.elements as QueriedElementRaw[]).map((el, i) => shapeQueriedElement(el, i));
    return { total: raw.total, shown: elements.length, truncated: raw.total > elements.length, elements };
  }

  /**
   * What the active page says about itself: title/description/canonical/
   * lang/charset/robots, Open Graph and Twitter cards, parsed JSON-LD,
   * feed and icon links, and its headings. Collected in-page with a fixed
   * function (raw JSON-LD texts cross back unparsed); shaping, bounding
   * and parsing happen in Node (shapeMetadata). Read-only: does not
   * invalidate snapshot refs.
   */
  async extractMetadata(): Promise<PageMetadata> {
    return this.readMetadata(this.active());
  }

  /** The metadata collection behind extractMetadata, for a specific tab
   * (the crawl's temporary tab is never the active one). */
  private async readMetadata(entry: PageEntry, timeoutMs: number = config.navTimeoutMs): Promise<PageMetadata> {
    // Bounded by racePageTimeout (a wedged page must fail the call, not
    // hang it), and every scalar is sliced IN-PAGE: a page script can set
    // document.title to a 50M-char string cheaply, and Node caps at 500
    // chars only after the whole string crossed CDP and Array.from ran
    // over it. Node's shapeMetadata caps again at 500.
    const raw = (await this.racePageTimeout(
      entry,
      entry.page.evaluate(() => {
        const metaContent = (selector: string): string | null => {
          const el = document.querySelector(selector);
          const content = el ? el.getAttribute("content") : null;
          return content === null ? null : content.slice(0, 2000);
        };
        // URL-valued card fields are resolved absolute against the page URL;
        // a value that does not parse as a URL at all is kept as written.
        const resolveCardValue = (key: string, value: string): string => {
          const urlKeys = ["url", "image", "image:url", "video", "video:url", "audio", "audio:url", "player"];
          if (!urlKeys.includes(key)) return value;
          try {
            return new URL(value, location.href).href;
          } catch {
            return value;
          }
        };
        // Collected as key/value PAIRS, never a plain object: an
        // "og:__proto__" key assigned (or even defineProperty'd) on an
        // object does not reliably survive evaluate serialization to
        // Node, while pairs always do (the getStorage precedent). Node
        // rebuilds the records with Object.fromEntries.
        const openGraphEntries: [string, string][] = [];
        const ogKeys = new Set<string>();
        document.querySelectorAll('meta[property^="og:"]').forEach((el) => {
          const content = el.getAttribute("content");
          if (content !== null) {
            const key = (el.getAttribute("property") ?? "").slice(3);
            if (!ogKeys.has(key) && ogKeys.size >= 50) return;
            ogKeys.add(key);
            openGraphEntries.push([key, resolveCardValue(key, content).slice(0, 2000)]);
          }
        });
        const twitterEntries: [string, string][] = [];
        const twitterKeys = new Set<string>();
        document.querySelectorAll('meta[name^="twitter:"], meta[property^="twitter:"]').forEach((el) => {
          const content = el.getAttribute("content");
          if (content !== null) {
            const key = (el.getAttribute("name") ?? el.getAttribute("property") ?? "").slice("twitter:".length);
            if (!twitterKeys.has(key) && twitterKeys.size >= 50) return;
            twitterKeys.add(key);
            twitterEntries.push([key, resolveCardValue(key, content).slice(0, 2000)]);
          }
        });
        const canonicalEl = document.querySelector('link[rel~="canonical"]');
        return {
          url: location.href.slice(0, 2000),
          title: document.title.slice(0, 2000),
          description: metaContent('meta[name="description"]'),
          canonical: canonicalEl ? (canonicalEl as HTMLLinkElement).href.slice(0, 2000) : null,
          lang: (document.documentElement.getAttribute("lang") ?? "").slice(0, 2000) || null,
          charset: (
            document.characterSet ||
            document.querySelector("meta[charset]")?.getAttribute("charset") ||
            ""
          ).slice(0, 2000),
          robots: metaContent('meta[name="robots"]'),
          openGraphEntries,
          twitterEntries,
          jsonLdBlocks: Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
            .slice(0, 20)
            .map((el) => (el.textContent ?? "").slice(0, 70000)),
          feeds: Array.from(document.querySelectorAll('link[rel="alternate"]'))
            // Only feed alternates: a localized-page alternate carries
            // hreflang (and usually no feed type), and a stylesheet alternate
            // carries a non-feed type — neither is a feed.
            .filter((el) => {
              if (el.hasAttribute("hreflang")) return false;
              const type = (el.getAttribute("type") ?? "").trim().toLowerCase();
              return type === "" || /rss|atom|json|xml/.test(type);
            })
            .slice(0, 20)
            .map((el) => ({
              href: (el as HTMLLinkElement).href.slice(0, 5000),
              type: (el.getAttribute("type") ?? "").slice(0, 2000),
              title: (el.getAttribute("title") ?? "").slice(0, 2000),
            })),
          icons: Array.from(document.querySelectorAll("link"))
            .filter((el) => (el.getAttribute("rel") ?? "").toLowerCase().includes("icon"))
            .slice(0, 20)
            .map((el) => (el as HTMLLinkElement).href.slice(0, 5000)),
          headings: Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6"))
            .slice(0, 50)
            .map((el) => ({
              level: Number(el.tagName[1]),
              text: ((el as HTMLElement).innerText ?? el.textContent ?? "").slice(0, 5000),
            })),
        };
      }),
      timeoutMs,
      "extract_metadata",
      false
    )) as RawMetadata;
    return shapeMetadata(raw);
  }

  /**
   * One table from the active page (the element at `ref` if given — a
   * table or any element containing one — else the page body), selected
   * by `index` among the tables found. The in-page reader is a fixed
   * function: it returns the header row (the LAST <thead> row, else a
   * leading <th> row), body rows with colspan cells repeated and rowspan
   * cells carried into the rows they span, padded to a uniform width, and
   * the body row count. Only a row's own cells are read, and text inside a
   * table nested in a cell is excluded. Cells are normalized and capped
   * in Node (shapeTable), then rendered as JSON data or as CSV/Markdown
   * text. Read-only.
   */
  async extractTable(opts: {
    ref?: string;
    index: number;
    maxRows: number;
    format: "json" | "csv" | "markdown";
  }): Promise<
    | (ShapedTable & { tables: number; index: number })
    | (ShapedTable & { tables: number; index: number; format: "csv" | "markdown"; text: string })
  > {
    const entry = this.active();
    const locator = opts.ref !== undefined ? this.resolveRef(opts.ref, entry) : entry.page.locator("body");
    const raw = (await this.racePageTimeout(
      entry,
      locator.evaluate(
        (root, args) => {
          const rootEl = root as unknown as Element;
          const tables: Element[] = [];
          if (rootEl.tagName === "TABLE") tables.push(rootEl);
          rootEl.querySelectorAll("table").forEach((t) => tables.push(t));
          const cellText = (cell: Element): string => {
            // Text of the cell's OWN content: strip any table nested inside
            // it (its text belongs to that table, and its cells are not
            // columns of this row).
            const clone = cell.cloneNode(true) as HTMLElement;
            clone.querySelectorAll("table").forEach((t) => t.remove());
            return (clone.textContent ?? "").slice(0, 5000);
          };
          // A row's OWN cells (`row.cells`): querySelectorAll("th, td") would
          // also return cells of a table nested inside one of this row's cells.
          const ownCells = (row: Element): Element[] => Array.from((row as unknown as HTMLTableRowElement).cells);
          const spanOf = (cell: Element, attr: string): number => {
            const span = parseInt(cell.getAttribute(attr) ?? "1", 10);
            return Number.isFinite(span) && span > 0 ? Math.min(span, 1000) : 1;
          };
          // Expansion budgets, enforced HERE before anything crosses back
          // to Node (shapeTable re-checks the column cap): a row of
          // colspan=1000 cells would otherwise expand to millions of
          // columns in the renderer, pad every row to that width, and
          // serialize gigabytes over CDP. Columns, total placed cells and
          // total placed characters (a repeated cell's text is serialized
          // per placement) are all capped; hitting a cap truncates.
          const MAX_EXPANDED_COLUMNS = 100;
          const MAX_EXPANDED_CELLS = 100000;
          const MAX_EXPANDED_CHARS = 2000000;
          const expansion = { cells: 0, chars: 0, truncated: false };
          // Expand a run of rows: colspan repeats a cell across columns,
          // rowspan carries it down into the rows it spans (as occupied
          // slots later cells must skip), consistently with the colspan
          // repetition convention.
          const expandRows = (rows: Element[]): string[][] => {
            const carried = new Map<number, { text: string; rowsLeft: number }>();
            return rows.map((row) => {
              if (expansion.truncated) return [];
              const carriedAtStart = new Map(carried);
              const out: (string | undefined)[] = [];
              const tryPlace = (atCol: number, text: string): boolean => {
                if (expansion.cells >= MAX_EXPANDED_CELLS || expansion.chars + text.length > MAX_EXPANDED_CHARS) {
                  expansion.truncated = true;
                  return false;
                }
                out[atCol] = text;
                expansion.cells++;
                expansion.chars += text.length;
                return true;
              };
              for (const [col, slot] of carriedAtStart) {
                if (!tryPlace(col, slot.text)) break;
              }
              let col = 0;
              for (const cell of ownCells(row)) {
                if (expansion.truncated) break;
                while (out[col] !== undefined) col++;
                if (col >= MAX_EXPANDED_COLUMNS) {
                  expansion.truncated = true;
                  break;
                }
                const colsTotal = spanOf(cell, "colspan");
                const cols = Math.min(colsTotal, MAX_EXPANDED_COLUMNS - col);
                const rowspan = spanOf(cell, "rowspan");
                const text = cellText(cell);
                for (let k = 0; k < cols; k++) {
                  if (!tryPlace(col + k, text)) break;
                  if (rowspan > 1) carried.set(col + k, { text, rowsLeft: rowspan - 1 });
                }
                col += cols;
                if (cols < colsTotal) expansion.truncated = true;
              }
              for (const [slotCol, slot] of carriedAtStart) {
                slot.rowsLeft--;
                if (slot.rowsLeft <= 0) carried.delete(slotCol);
              }
              return out.map((value) => value ?? "");
            });
          };
          const table = tables[args.index];
          if (!table) return { count: tables.length, selected: null };
          const thead = table.querySelector("thead");
          const ownRows = Array.from(table.querySelectorAll("tr")).filter((row) => row.closest("table") === table);
          // The LAST thead row is the header row: in a two-row grouped header
          // the first row labels column groups, the second names the columns
          // (using the first would lose the second row entirely).
          const theadRows = thead ? ownRows.filter((row) => thead.contains(row)) : [];
          let headers: string[] = [];
          // Rows of this table only (not a nested table's), thead excluded.
          let bodyRows = ownRows.filter((row) => !(thead && thead.contains(row)));
          const headerRow = theadRows.at(-1);
          if (headerRow) {
            headers = expandRows([headerRow])[0] ?? [];
          } else {
            const first = bodyRows[0];
            if (first && ownCells(first).some((cell) => cell.tagName === "TH")) {
              headers = expandRows([first])[0] ?? [];
              bodyRows = bodyRows.slice(1);
            }
          }
          const expandedBody = expandRows(bodyRows.slice(0, args.maxRows));
          const width = Math.max(headers.length, ...expandedBody.map((row) => row.length), 0);
          const pad = (row: string[]): string[] =>
            [...row, ...Array<string>(width - row.length).fill("")].slice(0, width);
          return {
            count: tables.length,
            selected: {
              // An absent header row stays absent ([]), never padded empties.
              headers: headers.length > 0 ? pad(headers) : headers,
              rows: expandedBody.map(pad),
              totalRows: bodyRows.length,
              truncated: expansion.truncated,
            },
          };
        },
        { index: opts.index, maxRows: opts.maxRows }
      ),
      config.navTimeoutMs,
      "extract_table",
      false
    )) as { count: number; selected: RawTable | null };
    if (raw.selected === null) {
      throw new Error(
        `extract_table: no table found at index ${opts.index} (${raw.count} table(s) found${
          opts.ref !== undefined ? ` within ref ${opts.ref}` : " on the page"
        })`
      );
    }
    const shaped = shapeTable(raw.selected, opts.maxRows);
    const base = { tables: raw.count, index: opts.index, ...shaped };
    if (opts.format === "json") return base;
    return {
      ...base,
      format: opts.format,
      text: opts.format === "csv" ? renderCsv(shaped) : renderMarkdown(shaped),
    };
  }

  /**
   * Wait until a response matching the filters completes in a tab
   * (default: the active tab), and return its traffic entry — the same
   * shape get_traffic shows, id included, so get_response_body can follow
   * it. The log is scanned first (completed matches with id > `sinceId`,
   * default 0 = everything logged), then the call subscribes to the
   * tab's response notifications (see the `response` listener) instead
   * of polling. The subscription and the first scan happen with no await
   * in between, so a response arriving in between cannot be missed.
   */
  async waitForResponse(opts: {
    urlContains: string;
    method?: string;
    status?: number;
    sinceId?: number;
    timeoutMs: number;
    tabId?: string;
    signal?: AbortSignal;
  }): Promise<TrafficEntry> {
    if (opts.signal?.aborted) throw new Error("Cancelled by the client before it started");
    const entry = this.tab(opts.tabId);
    const filter = {
      urlContains: opts.urlContains,
      method: opts.method,
      status: opts.status,
      sinceId: opts.sinceId ?? 0,
    };
    const describe = [
      `urlContains=${JSON.stringify(opts.urlContains)}`,
      ...(opts.method !== undefined ? [`method=${JSON.stringify(opts.method)}`] : []),
      ...(opts.status !== undefined ? [`status=${opts.status}`] : []),
      `sinceId=${filter.sinceId}`,
    ].join(", ");

    // The scan requires the same completion the subscribe path gets from
    // notify: an entry whose listener is still recording headers/size
    // (status alone is set first) must not short-circuit the wait.
    const isCompleteMatch = (e: TrafficEntry): boolean => entry.completedResponses.has(e) && isResponseMatch(e, filter);
    const existing = entry.traffic.find(isCompleteMatch);
    if (existing) return { ...existing };

    return new Promise<TrafficEntry>((resolve, reject) => {
      const settle = (finish: () => void): void => {
        clearTimeout(timer);
        entry.trafficWaiters.delete(waiter);
        opts.signal?.removeEventListener("abort", onAbort);
        finish();
      };
      const onAbort = (): void => {
        settle(() => reject(new Error("Cancelled by the client while waiting for a response")));
      };
      const waiter: TrafficWaiter = {
        notify: (traffic) => {
          if (!isResponseMatch(traffic, filter)) return;
          settle(() => resolve({ ...traffic }));
        },
        fail: (err) => settle(() => reject(err)),
      };
      const timer = setTimeout(() => {
        settle(() =>
          reject(
            new Error(
              `wait_for_response timed out after ${opts.timeoutMs}ms waiting for a matching response (${describe})`
            )
          )
        );
      }, opts.timeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      entry.trafficWaiters.add(waiter);
      // Belt and braces: re-scan now that the waiter is registered (still
      // synchronous, so this cannot miss or double-fire — a match found
      // here just resolves before any notification can).
      const arrived = entry.traffic.find(isCompleteMatch);
      if (arrived) waiter.notify(arrived);
    });
  }

  // -------------------------------------------------------------------
  // Reading the page
  // -------------------------------------------------------------------

  async getHtml(): Promise<string> {
    const entry = this.active();
    const html = await this.racePageTimeout(entry, entry.page.content(), config.navTimeoutMs, "get_html", false);
    return truncateText(html, config.maxResponseBytes);
  }

  /** Whitespace-normalized innerText — whole page (`<body>`) or a single ref. */
  async extractText(ref?: string): Promise<string> {
    const entry = this.active();
    const locator = ref !== undefined ? this.resolveRef(ref, entry) : entry.page.locator("body");
    const text = await this.racePageTimeout(entry, locator.innerText(), config.navTimeoutMs, "extract_text", false);
    return truncateText(normalizeWhitespace(text), config.maxResponseBytes);
  }

  /** Markdown conversion of a ref's HTML, or of the whole page body. */
  async extractMarkdown(ref?: string): Promise<string> {
    const entry = this.active();
    const locator = ref !== undefined ? this.resolveRef(ref, entry) : entry.page.locator("body");
    const html = await this.racePageTimeout(entry, locator.innerHTML(), config.navTimeoutMs, "extract_markdown", false);
    return truncateText(htmlToMarkdown(html), config.maxResponseBytes);
  }

  /** Console/pageerror events with id > `since` (default: everything
   * buffered), for a tab (default: the active tab). */
  consoleLog(since = 0, tabId?: string): ConsoleEvent[] {
    return this.tab(tabId).consoleEvents.filter((e) => e.id > since);
  }

  /**
   * Set how this session answers JavaScript dialogs from now on. Without
   * `once` the policy becomes the session's standing policy (and any
   * pending one-shot is dropped); with `once` it applies to the next
   * dialog only, after which the standing policy resumes (a
   * `beforeunload` dialog is always accepted and consumes neither).
   * Returns the policy now in force — for a `once` call, the one-shot
   * policy that will answer the next dialog.
   */
  setDialogHandler(opts: { action: DialogAction; promptText?: string; once?: boolean }): DialogPolicy & {
    once: boolean;
  } {
    const policy = sanitizeDialogPolicy(opts.action, opts.promptText);
    if (opts.once === true) {
      this.nextDialogPolicy = policy;
      return { ...policy, once: true };
    }
    this.dialogPolicy = policy;
    this.nextDialogPolicy = undefined;
    return { ...policy, once: false };
  }

  /** Dialogs a tab showed, with id > `since` (default: everything
   * buffered), for a tab (default: the active tab) — the dialog
   * counterpart of consoleLog. */
  dialogLog(since = 0, tabId?: string): DialogRecord[] {
    return this.tab(tabId).dialogEvents.filter((e) => e.id > since);
  }

  /** Race a wait against the caller's abort signal: the underlying
   * Playwright wait keeps its own timeout, but a client cancel settles
   * this call promptly (and frees its HTTP slot) instead of running the
   * wait out. The abandoned promise's rejection is suppressed. */
  private async withAbort<T>(run: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
    if (signal === undefined) return run;
    // Attach the suppression BEFORE the aborted check: callers construct
    // `run` (starting page work) before calling us, so an already-aborted
    // signal must not abandon it handlerless — its later rejection would
    // surface as a spurious unhandledRejection.
    void run.catch(() => {});
    if (signal.aborted) throw new Error(`Cancelled by the client (${what})`);
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new Error(`Cancelled by the client (${what})`));
      signal.addEventListener("abort", onAbort, { once: true });
      run.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      );
    });
  }

  /** Race an in-page promise against a timeout: Playwright applies no
   * default timeout to evaluate(), so on a page whose main thread is
   * busy-looping the await would never settle — inside mutate() that
   * wedges the tab's whole mutation queue forever. On timeout the
   * abandoned promise's rejection is suppressed; callers pass
   * `recreateOnTimeout` only for MUTATING calls (which already run
   * inside mutate(), like evaluate()): read-only calls fail with a
   * clear error and leave the (wedged) page untouched. */
  private async racePageTimeout<T>(
    entry: PageEntry,
    run: Promise<T>,
    ms: number,
    what: string,
    recreateOnTimeout: boolean
  ): Promise<T> {
    void run.catch(() => {});
    const TIMED_OUT = Symbol("pageTimedOut");
    let timer!: ReturnType<typeof setTimeout>;
    const raced = await Promise.race([
      run,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
      }),
    ]).finally(() => clearTimeout(timer));
    if (raced !== TIMED_OUT) return raced;
    if (recreateOnTimeout) {
      const pageBefore = entry.page;
      let recreateErr: unknown;
      try {
        await this.recreatePage(entry);
      } catch (err) {
        recreateErr = err;
      }
      // Only claim the reset when the page actually swapped: a failed
      // recreation leaves the wedged page in the tab, and the caller must
      // not proceed as if it were on a blank page.
      if (recreateErr === undefined && entry.page !== pageBefore) {
        throw new Error(`${what} timed out after ${ms}ms; the tab was reset to a blank page`);
      }
      const detail = recreateErr instanceof Error ? recreateErr.message.split("\n")[0] : String(recreateErr ?? "");
      throw new Error(
        `${what} timed out after ${ms}ms; resetting the tab failed${detail ? `: ${detail}` : ""} — the page may still be wedged`,
        recreateErr !== undefined ? { cause: recreateErr } : undefined
      );
    }
    throw new Error(`${what} timed out after ${ms}ms — the page may be wedged; navigate or reload and try again`);
  }

  evaluate(script: string, signal?: AbortSignal): Promise<unknown> {
    const ms = config.evalTimeoutMs;
    const entry = this.active();
    // Capture the page at enqueue: an earlier queued op may recreate the
    // tab (busy-loop timeout), and this call must then reject instead of
    // silently running on the replacement blank page.
    const pageAtEnqueue = entry.page;
    return this.mutate(
      entry,
      async () => {
        if (entry.page !== pageAtEnqueue) {
          throw new Error("Tab was reset while this evaluate was queued — re-run it on the new page");
        }
        const run = entry.page.evaluate(script);
        const timedOut = Symbol("timedOut");
        let timer!: ReturnType<typeof setTimeout>;
        const timeout = new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => resolve(timedOut), ms);
        });
        try {
          const result = await Promise.race([run, timeout]);
          if (result !== timedOut) return result;
          run.catch(() => {}); // rejects when the wedged page is closed below
          const pageBefore = entry.page;
          let recreateErr: unknown;
          try {
            await this.recreatePage(entry);
          } catch (err) {
            recreateErr = err;
          }
          if (recreateErr === undefined && entry.page !== pageBefore) {
            throw new Error(`evaluate timed out after ${ms}ms; the tab was reset to a blank page`);
          }
          const detail = recreateErr instanceof Error ? recreateErr.message.split("\n")[0] : String(recreateErr ?? "");
          throw new Error(
            `evaluate timed out after ${ms}ms; resetting the tab failed${detail ? `: ${detail}` : ""} — the page may still be wedged`,
            recreateErr !== undefined ? { cause: recreateErr } : undefined
          );
        } finally {
          clearTimeout(timer);
          this.invalidateSnapshot(entry);
        }
      },
      signal
    );
  }

  /** The CDP session carrying this tab's emulation overrides, created
   * on first use and kept for the page's lifetime: overrides applied on
   * a CDP session die with it, so detaching after each `emulate` call
   * would silently drop them. */
  private async emulationCdpSession(entry: PageEntry): Promise<CDPSession> {
    if (!entry.emulationCdp) {
      // creation has no timeout option: race it at the navigation budget
      // (mirroring historyStep) so a stalled attach cannot wedge the tab's
      // mutation queue forever. The creation itself continues in the
      // background and still lands on the entry when it settles (only if
      // the tab still points at that page), so the next call reuses it —
      // it is the tab's long-lived session and is never detached here.
      const page = entry.page;
      const creation = this.context.newCDPSession(page).then((cdp) => {
        cdp.on("close", () => {
          if (entry.emulationCdp === cdp) entry.emulationCdp = undefined;
        });
        if (entry.page === page) entry.emulationCdp = cdp;
        return cdp;
      });
      creation.catch(() => {});
      let sessionTimer!: ReturnType<typeof setTimeout>;
      try {
        return await Promise.race([
          creation,
          new Promise<never>((_resolve, reject) => {
            sessionTimer = setTimeout(
              () => reject(new Error(`CDP session creation timed out after ${config.navTimeoutMs}ms`)),
              config.navTimeoutMs
            );
          }),
        ]);
      } finally {
        clearTimeout(sessionTimer);
      }
    }
    return entry.emulationCdp;
  }

  /** Apply a full emulation state to a tab's page: viewport and media
   * features through Playwright, the rest over one CDP session. The
   * media features go in a single emulateMedia call carrying the whole
   * state, so setting one never resets another. `onApplied`, when given,
   * is called after each field lands live, so a caller can keep its
   * stored state in step with the page if a later step fails. */
  private async applyEmulation(
    entry: PageEntry,
    state: EmulationState,
    onApplied?: (field: keyof EmulationState) => void,
    preservedGeoOrigin?: string
  ): Promise<void> {
    if (
      state.userAgent !== undefined ||
      state.locale !== undefined ||
      state.timezoneId !== undefined ||
      state.geolocation !== undefined
    ) {
      const cdp = await this.emulationCdpSession(entry);
      if (state.userAgent !== undefined) {
        await cdp.send(
          "Emulation.setUserAgentOverride",
          { userAgent: state.userAgent },
          { timeout: config.navTimeoutMs }
        );
        onApplied?.("userAgent");
      }
      if (state.locale !== undefined) {
        await cdp.send("Emulation.setLocaleOverride", { locale: state.locale }, { timeout: config.navTimeoutMs });
        onApplied?.("locale");
      }
      if (state.timezoneId !== undefined) {
        try {
          await cdp.send(
            "Emulation.setTimezoneOverride",
            { timezoneId: state.timezoneId },
            { timeout: config.navTimeoutMs }
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
          throw new Error(`Invalid timezoneId: ${JSON.stringify(state.timezoneId)} — ${detail}`, { cause: err });
        }
        onApplied?.("timezoneId");
      }
      if (state.geolocation !== undefined) {
        // Grant scoped to this tab's current http(s) origin where there
        // is one: a context-wide grant would silently give every other
        // tab/popup of every origin geolocation. The granted origin (or
        // "" for a context-wide fallback from an opaque-origin page) is
        // tracked so reset/close can revoke it (see clearEmulation).
        // `preservedGeoOrigin` (recreatePage) re-grants the tab's previous
        // origin explicitly instead of re-deriving one from the fresh
        // about:blank page, which would widen it to context-wide.
        // The whole grant→track→override sequence runs under the session
        // geo lock, and a failed override rolls the tracking back: a
        // cross-tab reset must not clearPermissions between another tab's
        // grant and its bookkeeping, and a grant whose override failed
        // must not strand a permission nobody reports.
        let origin: string | undefined;
        if (preservedGeoOrigin !== undefined && preservedGeoOrigin !== "") {
          origin = preservedGeoOrigin;
        } else {
          try {
            const url = new URL(entry.page.url());
            if (url.protocol === "http:" || url.protocol === "https:") origin = url.origin;
          } catch {
            origin = undefined;
          }
        }
        const originKey = origin ?? "";
        await this.withGeoLock(async () => {
          if (origin !== undefined) {
            await this.context.grantPermissions(["geolocation"], { origin });
          } else {
            await this.context.grantPermissions(["geolocation"]);
          }
          // Re-grant on the same origin keeps the tab's single holding;
          // a different origin releases the previous one first, so it
          // cannot strand in the counts after this tab moves on.
          const newlyTracked = entry.geoGrantedOrigin !== originKey;
          if (newlyTracked) {
            this.untrackGeoGrant(entry);
            entry.geoGrantedOrigin = originKey;
            this.geoGrantCounts.set(originKey, (this.geoGrantCounts.get(originKey) ?? 0) + 1);
          }
          try {
            await cdp.send("Emulation.setGeolocationOverride", state.geolocation, {
              timeout: config.navTimeoutMs,
            });
          } catch (err) {
            // Roll back only a holding THIS call newly tracked: untrack it
            // (the revoke check still runs — while other tabs hold grants
            // it clears nothing, and their final release clears the
            // context permission then, this origin included). A failed
            // re-grant of an already-held origin must leave the live grant
            // and tracking intact: the previous override is still in
            // force and the stored state still describes it.
            if (newlyTracked) {
              this.untrackGeoGrant(entry);
              await this.clearGeolocationPermissionsIfUnusedLocked();
            }
            throw err;
          }
        });
        onApplied?.("geolocation");
      }
    }
    if (state.viewport !== undefined) {
      await entry.page.setViewportSize(state.viewport);
      onApplied?.("viewport");
    }
    if (state.colorScheme !== undefined || state.media !== undefined || state.reducedMotion !== undefined) {
      await entry.page.emulateMedia({
        colorScheme: state.colorScheme ?? null,
        media: state.media ?? null,
        reducedMotion: state.reducedMotion ?? null,
      });
      if (state.colorScheme !== undefined) onApplied?.("colorScheme");
      if (state.media !== undefined) onApplied?.("media");
      if (state.reducedMotion !== undefined) onApplied?.("reducedMotion");
    }
  }

  /** Clear every override this tab's stored state says is in force, and
   * nothing the tab never set. Only called for a reset, before the
   * stored state is replaced with the empty one. `onCleared`, when given,
   * is called after each field is cleared live (see applyEmulation). */
  private async clearEmulation(entry: PageEntry, onCleared?: (field: keyof EmulationState) => void): Promise<void> {
    const prev = entry.emulation;
    if (prev.viewport !== undefined) {
      await entry.page.setViewportSize(DEFAULT_VIEWPORT);
      onCleared?.("viewport");
    }
    if (prev.colorScheme !== undefined || prev.media !== undefined || prev.reducedMotion !== undefined) {
      await entry.page.emulateMedia({ colorScheme: null, media: null, reducedMotion: null });
      if (prev.colorScheme !== undefined) onCleared?.("colorScheme");
      if (prev.media !== undefined) onCleared?.("media");
      if (prev.reducedMotion !== undefined) onCleared?.("reducedMotion");
    }
    if (
      prev.userAgent !== undefined ||
      prev.locale !== undefined ||
      prev.timezoneId !== undefined ||
      prev.geolocation !== undefined
    ) {
      const cdp = await this.emulationCdpSession(entry);
      // An empty value disables each of these overrides (per the CDP
      // protocol); geolocation has a dedicated clear command.
      if (prev.userAgent !== undefined) {
        await cdp.send("Emulation.setUserAgentOverride", { userAgent: "" }, { timeout: config.navTimeoutMs });
        onCleared?.("userAgent");
      }
      if (prev.locale !== undefined) {
        await cdp.send("Emulation.setLocaleOverride", { locale: "" }, { timeout: config.navTimeoutMs });
        onCleared?.("locale");
      }
      if (prev.timezoneId !== undefined) {
        await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" }, { timeout: config.navTimeoutMs });
        onCleared?.("timezoneId");
      }
      if (prev.geolocation !== undefined) {
        await cdp.send("Emulation.clearGeolocationOverride", {}, { timeout: config.navTimeoutMs });
        // Revoke the permission grant too (the CDP clear only drops the
        // coordinates override): when this was the last tab holding a
        // grant, clearPermissions removes it context-wide so later
        // tabs/popups do not silently keep geolocation access. Under the
        // geo lock, so the release+revoke cannot interleave with another
        // tab's grant→track sequence.
        await this.withGeoLock(async () => {
          this.untrackGeoGrant(entry);
          await this.clearGeolocationPermissionsIfUnusedLocked();
        });
        onCleared?.("geolocation");
      }
    }
  }

  /**
   * Set (or, with `reset`, clear) emulation overrides on the active tab
   * and return the full state now in force there. The state is stored on
   * the tab and re-applied when its page is recreated (see
   * recreatePage), so it survives an evaluate-timeout reset. It applies
   * to this one tab only — popups and new tabs start un-emulated.
   * Invalidates snapshot refs, like any layout-changing mutation.
   */
  emulate(patch: EmulationPatch, signal?: AbortSignal): Promise<EmulationState> {
    if (!hasEmulationPatch(patch)) {
      throw new Error(
        "emulate requires at least one field to set (`viewport`, `colorScheme`, `reducedMotion`, `media`, " +
          "`userAgent`, `locale`, `timezoneId`, `geolocation`), or `reset: true`"
      );
    }
    const entry = this.active();
    return this.mutate(
      entry,
      async () => {
        // `applied` tracks what is actually live, field by field: apply/clear
        // report each landing, so if a later step fails mid-call the stored
        // state left behind describes the page as it is (a stale full state
        // would make a later reset miss the leaked override). Fields given
        // alongside `reset` are applied after the clear.
        const applied: EmulationState = { ...cloneEmulation(entry.emulation) };
        // Write-through: entry.emulation tracks live state field-by-field, so
        // the framenavigated handler (which re-applies media emulation from
        // entry.emulation mid-reset) can never resurrect a just-cleared
        // override. Replacing the object (not mutating prev) leaves
        // clearEmulation's captured `prev` intact.
        const recordCleared = (field: keyof EmulationState): void => {
          delete applied[field];
          entry.emulation = cloneEmulation(applied);
        };
        try {
          // A timezone the browser does not know is the one value here that
          // can be rejected after passing the schema's shape check, so it is
          // validated BEFORE anything is cleared or applied: if it is
          // refused, nothing in this call has touched the page. Chrome
          // silently accepts an unknown zone over CDP, so validity is
          // checked with Intl first; a CDP refusal is still wrapped (in
          // applyEmulation) for backends that do refuse one.
          if (patch.timezoneId !== undefined && !isValidTimezoneId(patch.timezoneId)) {
            throw new Error(`Invalid timezoneId: ${JSON.stringify(patch.timezoneId)} — not a recognised IANA timezone`);
          }
          const next = mergeEmulation(entry.emulation, patch);
          if (patch.reset === true) {
            await this.clearEmulation(entry, recordCleared);
          }
          if (Object.keys(next).length > 0) {
            await this.applyEmulation(entry, next, (field) => {
              const value = next[field];
              if (value !== undefined) {
                // EmulationState fields are all optional; assign through a
                // record view since the union of field types resists a
                // direct indexed write.
                (applied as Record<string, unknown>)[field] =
                  field === "viewport" || field === "geolocation" ? { ...(value as object) } : value;
                entry.emulation = cloneEmulation(applied);
              }
            });
          }
          entry.emulation = cloneEmulation(applied);
          return cloneEmulation(applied);
        } catch (err) {
          entry.emulation = cloneEmulation(applied);
          throw err;
        } finally {
          this.invalidateSnapshot(entry);
        }
      },
      signal
    );
  }

  /** Apply a full network-conditions state to a tab over the same CDP
   * session that carries its emulation overrides (both die with that
   * session, which is why the session is kept for the page's lifetime). */
  private async applyNetworkConditions(
    entry: PageEntry,
    state: NetworkConditionsState,
    onNetworkApplied?: () => void
  ): Promise<void> {
    const cdp = await this.emulationCdpSession(entry);
    const cdpState = toCdpNetworkConditions(state);
    await cdp.send(
      "Network.emulateNetworkConditions",
      {
        offline: cdpState.offline,
        latency: cdpState.latency,
        downloadThroughput: cdpState.downloadThroughput,
        uploadThroughput: cdpState.uploadThroughput,
      },
      { timeout: config.navTimeoutMs }
    );
    // Recorded once the first send lands: if the CPU-throttle send then
    // fails, the stored state still describes the live network conditions
    // instead of silently reverting to the stale previous state.
    onNetworkApplied?.();
    await cdp.send(
      "Emulation.setCPUThrottlingRate",
      { rate: cdpState.cpuThrottlingRate },
      { timeout: config.navTimeoutMs }
    );
  }

  /**
   * Set (or, with preset "none", clear) network/CPU throttling on the
   * active tab and return the conditions now in force. Stored on the tab
   * and re-applied when its page is recreated, like the emulation
   * overrides. Queued behind the tab's other mutations, but — unlike
   * emulate — it does not invalidate snapshot refs: throttling changes no
   * document structure, so the elements refs point at are unaffected.
   */
  setNetworkConditions(patch: NetworkConditionsPatch, signal?: AbortSignal): Promise<NetworkConditionsState> {
    if (!hasNetworkPatch(patch)) {
      throw new Error(
        "set_network_conditions requires at least one field (`offline`, `latencyMs`, `downloadKbps`, " +
          "`uploadKbps`, `cpuSlowdown`) or a `preset`"
      );
    }
    const entry = this.active();
    return this.mutate(
      entry,
      async () => {
        const next = resolveNetworkConditions(entry.networkConditions, patch);
        await this.applyNetworkConditions(entry, next, () => {
          entry.networkConditions = next;
        });
        entry.networkConditions = next;
        return { ...next };
      },
      signal
    );
  }

  /** Screenshot the active tab, or a single element when `ref` is given
   * (fullPage/clip don't apply to an element screenshot). */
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
    const timeout = config.navTimeoutMs;
    const buf =
      opts.ref !== undefined
        ? await this.resolveRef(opts.ref).screenshot({ type, quality, timeout })
        : await this.active().page.screenshot({ type, quality, fullPage: opts.fullPage, clip: opts.clip, timeout });
    assertBinarySize(buf, "Screenshot");
    return { data: buf.toString("base64"), mimeType: type === "jpeg" ? "image/jpeg" : "image/png" };
  }

  /** Render the active tab to a PDF. Chromium-only, and only in headless
   * mode; a stealth backend may also refuse depending on how it patches
   * Chromium's print pipeline. */
  async pdf(opts: { format?: string; landscape?: boolean } = {}): Promise<{
    format: string;
    sizeBytes: number;
    contentBase64: string;
  }> {
    const format = opts.format ?? "Letter";
    const activeEntry = this.active();
    const buf = await this.racePageTimeout(
      activeEntry,
      activeEntry.page.pdf({ format, landscape: opts.landscape ?? false }),
      config.navTimeoutMs,
      "pdf",
      false
    );
    assertBinarySize(buf, "PDF");
    return { format, sizeBytes: buf.length, contentBase64: buf.toString("base64") };
  }

  // -------------------------------------------------------------------
  // Traffic
  // -------------------------------------------------------------------

  getTraffic(tabId?: string): TrafficEntry[] {
    return this.tab(tabId).traffic;
  }

  /** A tab's WebSocket connections and messages, cut to `limit` messages
   * and MAX_RESPONSE_BYTES. Page content, not redacted. */
  webSocketMessages(opts: { tabId?: string; urlContains?: string; since?: number; limit: number }): WebSocketResult {
    const { connections, messages } = this.tab(opts.tabId).webSockets.read(opts);
    return shapeWebSocketResult(connections, messages, opts.limit, config.maxResponseBytes);
  }

  /** Empty a tab's traffic log together with its side-tables: an
   * in-flight pre-clear request's response must not notify waiters (or
   * resurrect a body) for an entry that is no longer in the log. Shared
   * by clear_traffic and analyze_traffic so both resets are identical. */
  private resetTrafficLog(entry: PageEntry): void {
    entry.traffic = [];
    entry.byRequest = new WeakMap();
    entry.responses = new WeakMap();
    entry.cookieMeta = new WeakMap();
    entry.completedResponses = new WeakSet();
    entry.webSockets.reset();
  }

  clearTraffic(tabId?: string): void {
    this.resetTrafficLog(this.tab(tabId));
  }

  /**
   * The response body for one captured traffic entry (`id` from
   * get_traffic/analyze_traffic), read on demand from the Playwright
   * Response kept for that entry. Text-like bodies come back as UTF-8
   * truncated to MAX_RESPONSE_BYTES; anything else as base64 under the
   * MAX_DOWNLOAD_BYTES cap. Bodies are page content, returned exactly as
   * the page sent them — they are not redacted.
   */
  async getResponseBody(id: number, tabId?: string) {
    const entry = this.tab(tabId);
    const traffic = entry.traffic.find((e) => e.id === id);
    if (!traffic) {
      throw new Error(
        `Unknown traffic id: ${id} — no captured request with that id in this tab ` +
          "(ids come from get_traffic / analyze_traffic)"
      );
    }
    if (traffic.failure !== undefined) {
      throw new Error(`Traffic id ${id} failed (${traffic.failure}) and has no response body`);
    }
    const response = entry.responses.get(traffic);
    if (!response) {
      // No Response was ever recorded for this entry: the request is
      // still in flight (or never got one).
      throw new Error(`Traffic id ${id} has no response yet — the request may still be in flight`);
    }
    const status = traffic.status ?? response.status();
    if (status >= 300 && status < 400) {
      throw new Error(`Traffic id ${id} is a redirect response (status ${status}) and has no body`);
    }
    // Fall back to the live response's content-type when the listener has
    // not recorded one yet (it sets status and the live Response first,
    // then awaits headers): classification and the returned mimeType must
    // not depend on that race — tryReadTextBody already reads it this way.
    let headerMimeType: string | undefined;
    try {
      headerMimeType = response.headers()["content-type"];
    } catch {
      headerMimeType = undefined;
    }
    const rawMimeType = traffic.mimeType ?? headerMimeType;
    // An event stream never ends: waiting out the full navigation timeout
    // for a body that can never complete buys nothing (the HAR path skips
    // these immediately, in readTextBodyForHar).
    if (/text\/event-stream/i.test(rawMimeType ?? "")) {
      throw new Error(
        `Traffic id ${id} is an event-stream response (text/event-stream) and has no complete body to return`
      );
    }
    let buf: Buffer | null;
    try {
      buf = await responseBodyWithTimeout(response, config.navTimeoutMs);
    } catch (err) {
      throw new Error(
        `Response body for traffic id ${id} is no longer available ` +
          "(the browser discards response bodies after navigation)",
        { cause: err }
      );
    }
    if (buf === null) {
      throw new Error(
        `Response body for traffic id ${id} did not finish within ${config.navTimeoutMs}ms ` +
          "(a never-ending stream has no complete body to return)"
      );
    }
    const mimeType = rawMimeType !== undefined ? truncateText(rawMimeType, 1024) : null;
    if (looksTextLike(rawMimeType)) {
      return {
        id: traffic.id,
        url: traffic.url,
        status,
        mimeType,
        sizeBytes: buf.length,
        encoding: "utf8" as const,
        body: truncateText(buf.toString("utf8"), config.maxResponseBytes),
      };
    }
    assertBinarySize(buf, "Response body");
    return {
      id: traffic.id,
      url: traffic.url,
      status,
      mimeType,
      sizeBytes: buf.length,
      encoding: "base64" as const,
      body: buf.toString("base64"),
    };
  }

  /** A captured response's body as text, when it is still readable and
   * text-like — capped at 65536 bytes on a character boundary. Anything
   * else (failed, redirect, binary, discarded after navigation) is
   * simply absent from a HAR export, never an error there. The MIME type
   * is read from the live response when the traffic entry has none yet:
   * the response listener records headers asynchronously, and an export
   * made in that window should not lose the body (or the type) to the
   * race. */
  private async tryReadTextBody(
    entry: PageEntry,
    traffic: TrafficEntry
  ): Promise<{ bodyText?: string; mimeType?: string; decodedSizeBytes?: number }> {
    return readTextBodyForHar(entry.responses.get(traffic), traffic);
  }

  /**
   * Export a tab's captured traffic (optionally only URLs containing a
   * substring) as a HAR 1.2 document, for browser devtools and standard
   * HAR tooling. Cookie headers are whatever the traffic log holds —
   * already scrubbed unless ALLOW_COOKIES is on. The document is bounded
   * to MAX_RESPONSE_BYTES by dropping the oldest entries (recorded in
   * `log.comment`); it is never byte-truncated, so it always parses.
   * With `includeBodies`, still-readable text-like response bodies are
   * embedded (each capped at 65536 bytes); binary bodies never are.
   */
  async exportHar(opts: { tabId?: string; urlContains?: string; includeBodies?: boolean }): Promise<string> {
    const entry = this.tab(opts.tabId);
    const includeBodies = opts.includeBodies ?? false;
    // Snapshot the selection first: with includeBodies the loop awaits a
    // body read per entry, and iterating the live array would visit (and
    // chase in-flight entries appended during the export) requests that
    // did not exist when the export was called.
    const selected =
      opts.urlContains !== undefined
        ? entry.traffic.filter((t) => t.url.includes(opts.urlContains as string))
        : [...entry.traffic];
    const harEntries: (TrafficEntry & { bodyText?: string })[] = selected.map((traffic) => ({ ...traffic }));
    if (includeBodies) {
      // Read bodies NEWEST-first under a cumulative budget: buildHar
      // drops the OLDEST entries to fit MAX_RESPONSE_BYTES, so reading
      // every body first (1000 × 64KiB retained, then discarded by the
      // cap) is pure waste and event-loop-blocking serialization work.
      // Once the retained body bytes would exceed the response cap,
      // older entries keep their metadata only.
      let retainedBodyBytes = 0;
      // Total deadline for the whole loop: a body that times out retains
      // 0 bytes, so the retained-bytes break alone would visit every entry
      // at ~1s each (~17 minutes at the default 1000-entry cap) on a page
      // holding many slow-drip streams open. Past the deadline the
      // remainder exports metadata-only, as buildHar tolerates.
      const bodyDeadline = Date.now() + config.navTimeoutMs;
      for (let i = selected.length - 1; i >= 0; i--) {
        const traffic = selected[i] as TrafficEntry;
        if (retainedBodyBytes > config.maxResponseBytes || Date.now() >= bodyDeadline) break;
        const { bodyText, mimeType, decodedSizeBytes } = await this.tryReadTextBody(entry, traffic);
        const target = harEntries[i] as TrafficEntry & { bodyText?: string };
        if (decodedSizeBytes !== undefined) target.decodedSizeBytes = decodedSizeBytes;
        if (mimeType !== undefined) target.mimeType = mimeType;
        if (bodyText !== undefined) {
          target.bodyText = bodyText;
          retainedBodyBytes += Buffer.byteLength(bodyText, "utf8");
        }
      }
    }
    // Refresh the snapshot copies from their live sources (preserving any
    // body read above): response listeners complete headers/status/size on
    // the originals while the body loop awaits, and the copies must not
    // export those entries without what landed in the meantime.
    for (let i = 0; i < harEntries.length; i++) {
      const copy = harEntries[i] as TrafficEntry & { bodyText?: string };
      const bodyText = copy.bodyText;
      const loopMimeType = copy.mimeType;
      const loopDecodedSizeBytes = copy.decodedSizeBytes;
      Object.assign(copy, selected[i]);
      if (bodyText !== undefined) copy.bodyText = bodyText;
      else delete copy.bodyText;
      // The body loop may have read a live mimeType/size the listener had
      // not recorded on the source yet: never let a still-pending source
      // field (absent, or assigned undefined) blank those out.
      if (!copy.mimeType && loopMimeType) copy.mimeType = loopMimeType;
      if (copy.decodedSizeBytes === undefined && loopDecodedSizeBytes !== undefined) {
        copy.decodedSizeBytes = loopDecodedSizeBytes;
      }
    }
    const title = truncateText(await this.boundedTitle(entry), MAX_TITLE_BYTES);
    const har = buildHar(harEntries, {
      version: VERSION,
      includeBodies,
      maxBytes: config.maxResponseBytes,
      pageTitle: title,
    });
    return JSON.stringify(har, null, 2);
  }

  /** Find one captured traffic entry or fail with the same message
   * get_response_body uses — one wording for "no such id" everywhere. */
  private findTrafficEntry(entry: PageEntry, id: number): TrafficEntry {
    const traffic = entry.traffic.find((e) => e.id === id);
    if (!traffic) {
      throw new Error(
        `Unknown traffic id: ${id} — no captured request with that id in this tab ` +
          "(ids come from get_traffic / analyze_traffic)"
      );
    }
    return traffic;
  }

  /** Reverse-engineer a tab's backend API from its captured traffic (see
   * discoverApiFromTraffic in insight.ts). Read-only. */
  discoverApi(opts: { tabId?: string; urlContains?: string; includeStatic?: boolean; limit?: number }) {
    const entry = this.tab(opts.tabId);
    return discoverApiFromTraffic(entry.traffic, {
      urlContains: opts.urlContains,
      includeStatic: opts.includeStatic,
      limit: opts.limit,
    });
  }

  /** Render one captured request as a runnable curl/fetch/httpie snippet
   * (see formatRequestExport in insight.ts): pseudo/hop-by-hop headers
   * dropped, shell-quoted, a truncated body and a scrubbed cookie header
   * called out in leading comments. Read-only. */
  exportRequest(id: number, opts: { tabId?: string; format: RequestExportFormat }): string {
    const entry = this.tab(opts.tabId);
    const traffic = this.findTrafficEntry(entry, id);
    const snippet = formatRequestExport(traffic, opts.format, { allowCookies: config.allowCookies });
    return truncateText(snippet, config.maxResponseBytes);
  }

  /**
   * Re-send a captured request FROM INSIDE the page (see the
   * replay_request tool description for the security reasoning). The
   * request goes out through a fixed in-page fetch() function — never a
   * Node-side HTTP client — so it passes the request guard, the request
   * rules and the traffic log, obeys CORS, and carries the page's own
   * cookies exactly like a request the page made. The final URL is
   * additionally run through assertUrlAllowed up front so a blocked
   * override fails immediately, before anything is sent. A captured
   * body or URL that was truncated at capture time is refused (with no
   * `body`/`url` override respectively) rather than replayed corrupted.
   * Mutating: queued behind
   * the tab's other mutations and invalidates snapshot refs.
   */
  async replayRequest(opts: ReplayRequestInput & { signal?: AbortSignal }) {
    const entry = this.tab(opts.tabId);
    const traffic = this.findTrafficEntry(entry, opts.id);

    const method = opts.method ?? traffic.method;
    if (!isHttpToken(method)) {
      throw new Error(
        `Invalid method for replay_request: ${JSON.stringify(truncateText(method, 100))} is not an HTTP token`
      );
    }
    // Same header restrictions as request rules: no Host ever, no Cookie
    // while the cookie gate is off.
    validateRuleHeaders(opts.headers, opts.removeHeaders, config.allowCookies);

    let finalUrl: URL;
    try {
      finalUrl = new URL(opts.url ?? traffic.url, entry.page.url());
    } catch {
      throw new Error(
        `replay_request: cannot resolve the URL to replay (${JSON.stringify(truncateText(opts.url ?? traffic.url, 200))}) — ` +
          "pass an absolute http(s) URL as `url`"
      );
    }
    await assertUrlAllowed(finalUrl.href);

    // Same rule for the URL: a captured URL cut to MAX_URL_BYTES (marker
    // included) would silently replay to a corrupted path/query that
    // still passes the guard for the same host. Refuse it without an
    // explicit `url` override, like a truncated body.
    if (opts.url === undefined && traffic.urlTruncated) {
      throw new Error(
        `replay_request: traffic id ${opts.id}'s captured URL was truncated to ${MAX_URL_BYTES} bytes ` +
          "and cannot be replayed as-is — supply the full URL via `url`"
      );
    }
    if (opts.body === undefined && traffic.postData !== undefined && traffic.postBodyTruncated) {
      throw new Error(
        `replay_request: traffic id ${opts.id}'s captured body was truncated to MAX_POST_BODY_BYTES ` +
          `(${config.maxPostBodyBytes}) bytes and cannot be replayed as-is — supply the full body via \`body\``
      );
    }
    const upperMethod = method.toUpperCase();
    let finalBody = opts.body !== undefined ? opts.body : traffic.postData;
    // An explicit empty body on GET/HEAD is the spelling for "send no
    // body": it overrides (drops) a captured body instead of tripping the
    // no-body rule below — omitting `body` would reuse the captured one.
    if (opts.body === "" && (upperMethod === "GET" || upperMethod === "HEAD")) finalBody = undefined;
    if (finalBody !== undefined && (upperMethod === "GET" || upperMethod === "HEAD")) {
      throw new Error(
        `replay_request: a ${upperMethod} request cannot carry a body (a fetch() page-context restriction) — ` +
          'pass `body: ""` to drop the captured body, or override `method` to one that can'
      );
    }
    // Cross-origin replay must not forward the captured request's
    // credentials to a different origin the caller chose at replay time:
    // every captured header whose NAME looks credential-bearing (the
    // shared isCredentialParamName definition: Authorization, any
    // *token*/*secret*/*session*/*api-key* header such as X-CSRF-Token or
    // X-Session-Id, ...) is removed when the final URL's origin differs
    // from the captured URL's origin (an explicitly re-supplied override
    // still wins, applied after removals by buildReplayHeaders).
    // Same-origin replays keep them, as before.
    const removeHeaders = [...(opts.removeHeaders ?? [])];
    const capturedOrigin: string | null = ((): string | null => {
      try {
        return new URL(traffic.url).origin;
      } catch {
        return null;
      }
    })();
    if (capturedOrigin === null || capturedOrigin !== finalUrl.origin) {
      for (const name of Object.keys(traffic.requestHeaders)) {
        if (isCredentialParamName(name.toLowerCase())) {
          removeHeaders.push(name);
        }
      }
    }
    const finalHeaders = buildReplayHeaders(traffic.requestHeaders, opts.headers, removeHeaders);

    return this.mutate(
      entry,
      async () => {
        try {
          const beforeCounter = entry.counter;
          const startedAt = Date.now();
          const evalPromise = entry.page.evaluate(
            async (args: {
              url: string;
              method: string;
              headers: Record<string, string>;
              body: string | null;
              timeoutMs: number;
              maxBodyBytes: number;
            }) => {
              // Pristine captures installed by the session init script
              // BEFORE any page script (non-writable bindings): a page
              // that replaced window.fetch/TextDecoder/AbortController
              // must not intercept this replay or its captured headers.
              // Fall back to the globals only where no capture exists.
              const w = window as unknown as Record<string, unknown>;
              const pristineFetch = (
                typeof w.__mcpBrowserFetch === "function" ? w.__mcpBrowserFetch : fetch
              ) as typeof fetch;
              const PristineAbortController = (
                typeof w.__mcpBrowserAbortController === "function" ? w.__mcpBrowserAbortController : AbortController
              ) as typeof AbortController;
              const PristineTextDecoder = (
                typeof w.__mcpBrowserTextDecoder === "function" ? w.__mcpBrowserTextDecoder : TextDecoder
              ) as typeof TextDecoder;
              const pristineNow = (
                typeof w.__mcpBrowserNow === "function" ? w.__mcpBrowserNow : performance.now.bind(performance)
              ) as () => number;
              const controller = new PristineAbortController();
              const timer = setTimeout(() => controller.abort(), args.timeoutMs);
              try {
                const start = pristineNow();
                const res = await pristineFetch(args.url, {
                  method: args.method,
                  headers: args.headers,
                  body: args.body ?? undefined,
                  credentials: "include",
                  signal: controller.signal,
                });
                const headers: Record<string, string> = {};
                res.headers.forEach((value, name) => {
                  headers[name] = value;
                });
                const mimeType = res.headers.get("content-type");
                const textLike = /^text\/|^application\/(json|javascript|xml|xhtml\+xml)\b|[+/]json\b|[+/]xml\b/i.test(
                  mimeType ?? ""
                );
                // Stream the body counting every byte but retaining only
                // the bounded prefix, so a huge response cannot balloon
                // page memory before Node ever sees a cap.
                let total = 0;
                let stored = 0;
                let truncated = false;
                const chunks: Uint8Array[] = [];
                if (res.body) {
                  const reader = res.body.getReader();
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value) continue;
                    total += value.byteLength;
                    if (stored < args.maxBodyBytes) {
                      const take = Math.min(value.byteLength, args.maxBodyBytes - stored);
                      chunks.push(value.subarray(0, take));
                      stored += take;
                      if (take < value.byteLength) truncated = true;
                    } else {
                      truncated = true;
                    }
                  }
                } else {
                  const buf = await res.arrayBuffer();
                  total = buf.byteLength;
                  truncated = total > args.maxBodyBytes;
                  chunks.push(new Uint8Array(buf.slice(0, Math.min(total, args.maxBodyBytes))));
                  stored = chunks[0].byteLength;
                }
                const out: {
                  ok: true;
                  status: number;
                  statusText: string;
                  headers: Record<string, string>;
                  mimeType: string | null;
                  finalUrl: string;
                  sizeBytes: number;
                  durationMs: number;
                  textBody?: string;
                  bodyTruncated?: boolean;
                  bodyNote?: string;
                } = {
                  ok: true,
                  status: res.status,
                  statusText: res.statusText,
                  headers,
                  mimeType,
                  finalUrl: res.url,
                  sizeBytes: total,
                  durationMs: Math.round(pristineNow() - start),
                };
                if (textLike) {
                  const joined = new Uint8Array(stored);
                  let offset = 0;
                  for (const chunk of chunks) {
                    joined.set(chunk, offset);
                    offset += chunk.byteLength;
                  }
                  out.textBody = new PristineTextDecoder().decode(joined);
                  if (truncated) out.bodyTruncated = true;
                } else {
                  out.bodyNote =
                    "Response body omitted because it is not text-like" +
                    (mimeType ? ` (content-type: ${mimeType.slice(0, 200)})` : " (no content-type)");
                }
                return out;
              } catch (err) {
                const e = err as { name?: unknown; message?: unknown };
                return {
                  ok: false as const,
                  errorName: typeof e?.name === "string" ? e.name : "Error",
                  message: typeof e?.message === "string" ? e.message : String(err),
                };
              } finally {
                clearTimeout(timer);
              }
            },
            {
              url: finalUrl.href,
              method,
              headers: finalHeaders,
              body: finalBody ?? null,
              timeoutMs: opts.timeoutMs,
              maxBodyBytes: config.maxResponseBytes,
            }
          );
          void evalPromise.catch(() => {});
          const TIMED_OUT = Symbol("replayTimedOut");
          let timer!: ReturnType<typeof setTimeout>;
          const result = await Promise.race([
            evalPromise,
            new Promise<typeof TIMED_OUT>((resolve) => {
              timer = setTimeout(() => resolve(TIMED_OUT), opts.timeoutMs + 5000);
            }),
          ]).finally(() => clearTimeout(timer));
          if (result === TIMED_OUT) {
            // The in-page promise was abandoned above: if the main thread is
            // blocked its abort timer cannot fire, and the fetch could still
            // run (and mutate) after we report the timeout — racing the next
            // queued mutation. Recreate the page (as evaluate does on its
            // timeout), which kills the abandoned fetch with the old page.
            const pageBefore = entry.page;
            let recreateErr: unknown;
            try {
              await this.recreatePage(entry);
            } catch (err) {
              recreateErr = err;
            }
            const resetNote =
              recreateErr === undefined && entry.page !== pageBefore
                ? "the tab was reset to a blank page"
                : "resetting the tab failed — the page may still be wedged";
            throw new Error(
              `replay_request timed out after ${opts.timeoutMs}ms — the in-page fetch did not settle ` +
                `(the page-context abort fires at timeoutMs; this is the outer bound; ${resetNote})`,
              recreateErr !== undefined ? { cause: recreateErr } : undefined
            );
          }
          const fetched = result as ReplayFetchResult;
          // Correlate this replay's traffic entry by more than
          // method+URL: a page timer firing in the window between the
          // counter capture and the in-page fetch starting could
          // otherwise win the earliest-match search with its own request
          // to the same URL. Score candidates by captured-body equality
          // (in its possibly truncated captured form) and by how many of
          // the headers actually sent appear, with equal values, in the
          // captured request headers; earliest wins ties.
          const sentHeadersLower = new Map(
            Object.entries(finalHeaders).map(([name, value]) => [name.toLowerCase(), value] as const)
          );
          const scoreReplayCandidate = (e: TrafficEntry): number => {
            const capturedBody = e.postData;
            const expectedBody = finalBody === undefined ? undefined : truncateText(finalBody, config.maxPostBodyBytes);
            let score = capturedBody === expectedBody ? 2 : 0;
            const capturedLower = new Map(
              Object.entries(e.requestHeaders).map(([name, value]) => [name.toLowerCase(), value] as const)
            );
            let headersMatch = true;
            for (const [name, value] of sentHeadersLower) {
              if (capturedLower.get(name) !== value) {
                headersMatch = false;
                break;
              }
            }
            if (headersMatch) score += 1;
            return score;
          };
          const bestReplayCandidate = (candidates: TrafficEntry[]): TrafficEntry | undefined => {
            let best: TrafficEntry | undefined;
            let bestScore = -1;
            for (const candidate of candidates) {
              const score = scoreReplayCandidate(candidate);
              if (score > bestScore) {
                best = candidate;
                bestScore = score;
              }
            }
            return best;
          };
          if (!fetched.ok) {
            const detail = truncateText(`${fetched.errorName}: ${fetched.message}`, 500);
            if (fetched.errorName === "AbortError") {
              throw new Error(`replay_request timed out after ${opts.timeoutMs}ms (${detail})`);
            }
            // A redirect hop blocked by the guard (or a plain network
            // failure) rejects the in-page fetch exactly like a CORS
            // refusal does; the traffic log distinguishes them. Poll
            // briefly for this replay's entry to record its failure.
            const failureDeadline = Date.now() + 1000;
            let failedEntry: TrafficEntry | undefined;
            for (;;) {
              failedEntry = bestReplayCandidate(
                entry.traffic.filter(
                  (e) =>
                    e.id > beforeCounter &&
                    e.method.toUpperCase() === upperMethod &&
                    e.url === truncateText(finalUrl.href, MAX_URL_BYTES) &&
                    e.failure !== undefined
                )
              );
              if (failedEntry !== undefined || Date.now() >= failureDeadline) break;
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            if (failedEntry !== undefined) {
              const cause = /BLOCKED_BY_CLIENT/.test(failedEntry.failure ?? "")
                ? "a guard-blocked request"
                : "a network failure";
              throw new Error(
                `replay_request failed in the page context (${detail}). The traffic log shows this replay's ` +
                  `request failed with ${failedEntry.failure} (traffic id ${failedEntry.id}) — ${cause}, not a ` +
                  "CORS refusal; check the final URL against the guard settings"
              );
            }
            throw new Error(
              `replay_request failed in the page context (${detail}). The request is sent with fetch() inside the ` +
                "page, so this could be a CORS refusal, a forbidden-header/method failure, or a guard/network " +
                "failure (check the traffic log for this replay's entry): some headers cannot be set this way, " +
                "cookies are the page's own, and a cross-origin target must grant CORS for the response to be readable"
            );
          }
          // The replay is itself in the traffic log (it went through the
          // guard like any page request); find its entry id. The request
          // event precedes the response, so this is normally immediate —
          // poll briefly for listener lag. Correlate by method + URL,
          // preferring the entry whose captured body/headers fingerprint
          // matches what was sent (earliest wins ties, so a page polling
          // the same URL during the replay response does not win a
          // reverse search), comparing URLs in their captured (possibly
          // MAX_URL_BYTES-truncated) form so a long override URL matches.
          // No match yields trafficId null — never the sentinel 0, which is
          // not a valid entry id.
          const candidateUrls = new Set([
            truncateText(finalUrl.href, MAX_URL_BYTES),
            truncateText(fetched.finalUrl, MAX_URL_BYTES),
          ]);
          let trafficId: number | null = null;
          const deadline = Date.now() + 2000;
          let firstFoundAt: number | undefined;
          for (;;) {
            const found = bestReplayCandidate(
              entry.traffic.filter(
                (e) => e.id > beforeCounter && e.method.toUpperCase() === upperMethod && candidateUrls.has(e.url)
              )
            );
            if (found !== undefined) {
              firstFoundAt ??= Date.now();
              // A perfect fingerprint settles immediately; an imperfect
              // one gets a short grace for this replay's own entry (its
              // request event lands before its response does) to appear
              // and outscore an earlier page request to the same URL.
              if (scoreReplayCandidate(found) >= 3 || Date.now() - firstFoundAt >= 250) {
                trafficId = found.id;
                break;
              }
            }
            if (Date.now() >= deadline) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          const scrubbedHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(scrubCookieHeaders(fetched.headers))) {
            scrubbedHeaders[truncateChars(name, 100)] = truncateChars(value, 4096);
          }
          const replayed: {
            status: number;
            statusText: string;
            headers: Record<string, string>;
            mimeType: string | null;
            sizeBytes: number;
            body?: string;
            bodyNote?: string;
            durationMs: number;
            trafficId: number | null;
            trafficNote?: string;
          } = {
            status: fetched.status,
            statusText: truncateChars(fetched.statusText, 500),
            headers: scrubbedHeaders,
            mimeType: fetched.mimeType !== null ? truncateChars(fetched.mimeType, 1024) : null,
            sizeBytes: fetched.sizeBytes,
            durationMs:
              typeof fetched.durationMs === "number" ? Math.round(fetched.durationMs) : Date.now() - startedAt,
            trafficId,
            ...(trafficId === null
              ? { trafficNote: "no matching entry was found in the traffic log for this replay" }
              : {}),
          };
          if (fetched.textBody !== undefined) {
            replayed.body = truncateText(fetched.textBody, config.maxResponseBytes);
            if (fetched.bodyTruncated === true) {
              replayed.bodyNote = "Response body truncated to MAX_RESPONSE_BYTES";
            }
          } else {
            replayed.bodyNote = fetched.bodyNote ?? "Response body omitted";
          }
          return replayed;
        } finally {
          this.invalidateSnapshot(entry);
        }
      },
      opts.signal
    );
  }

  /**
   * Audit the active tab's page (or a given tab's): the document's
   * response headers, captured traffic, cookie attribute metadata
   * recorded at capture time, and the DOM's forms/subresources — judged
   * by the pure auditPagePure in insight.ts. Read-only.
   */
  async auditPage(tabId?: string) {
    const entry = this.tab(tabId);
    // Response headers land in the traffic log asynchronously after the
    // response event; give the listener a bounded moment to record the
    // document's headers (and its cookie metadata, recorded just before
    // them) so an audit made right after navigation is not a false alarm.
    const mainDocsNow = (): TrafficEntry[] =>
      entry.traffic.filter((e) => e.resourceType.toLowerCase() === "document" && e.isMainFrame === true);
    const findUrlMatchingDocument = (): TrafficEntry | undefined => {
      const wanted = truncateText(entry.page.url(), MAX_URL_BYTES);
      return [...mainDocsNow()].reverse().find((e) => e.url === wanted);
    };
    const findDocument = (): TrafficEntry | undefined => {
      // Only MAIN-frame documents describe this page, and only THIS page's
      // document may lend it headers. The URL-matching entry wins even
      // while its headers are still being recorded (the caller then
      // passes null = unknown rather than another document's headers).
      // The last-main-document fallback is kept ONLY for the two shapes
      // where no entry URL can equal page.url(): a same-document
      // navigation (pushState — same origin, document unchanged) and a
      // >MAX_URL_BYTES URL stored truncated. A script navigation to
      // about:blank (origin "null") or a cross-origin document therefore
      // yields no fallback instead of scoring page B with page A's
      // headers. Only main-frame documents are ever considered, so an
      // iframe's headers can never be scored as the main page's either.
      const direct = findUrlMatchingDocument();
      if (direct !== undefined) return direct;
      const last = mainDocsNow().at(-1);
      if (last === undefined) return undefined;
      if (last.urlTruncated === true) return last;
      try {
        const currentOrigin = new URL(entry.page.url()).origin;
        if (currentOrigin !== "null" && currentOrigin === new URL(last.url).origin) return last;
      } catch {
        /* unparseable stored URL: no fallback */
      }
      return undefined;
    };
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      // Only THIS page's URL-matching document breaks the wait: after a
      // click/script navigation to page B, the previous page's document
      // (with headers already recorded) must not cut the wait short and
      // lend page A's headers to page B's audit.
      const doc = findUrlMatchingDocument();
      if (doc !== undefined && doc.responseHeaders !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    let dom: AuditDom;
    try {
      dom = (await this.racePageTimeout(
        entry,
        entry.page.evaluate(() => {
          const resolveUrl = (value: string): string => {
            try {
              return new URL(value, location.href).href;
            } catch {
              return value.slice(0, 5000);
            }
          };
          const forms = Array.from(document.forms)
            .slice(0, 200)
            .map((form) => {
              let hasPasswordField = false;
              form.querySelectorAll("input").forEach((input) => {
                if ((input.getAttribute("type") ?? "").toLowerCase() === "password") hasPasswordField = true;
              });
              return {
                action: form.action,
                method: (form.method || "GET").toUpperCase(),
                hasPasswordField,
              };
            });
          const subresources: { url: string; kind: string; integrity?: string | null }[] = [];
          const collect = (selector: string, kind: string, urlOf: (el: Element) => string | null): void => {
            document.querySelectorAll(selector).forEach((el) => {
              if (subresources.length >= 500) return;
              const raw = urlOf(el);
              if (raw === null || raw === "") return;
              const integrity = kind === "script" || kind === "stylesheet" ? el.getAttribute("integrity") : undefined;
              subresources.push({
                url: resolveUrl(raw),
                kind,
                ...(integrity !== undefined ? { integrity } : {}),
              });
            });
          };
          collect("script[src]", "script", (el) => (el as HTMLScriptElement).src || el.getAttribute("src"));
          collect(
            'link[rel~="stylesheet" i][href]',
            "stylesheet",
            (el) => (el as HTMLLinkElement).href || el.getAttribute("href")
          );
          collect("img[src]", "image", (el) => (el as HTMLImageElement).src || el.getAttribute("src"));
          collect("iframe[src]", "iframe", (el) => (el as HTMLIFrameElement).src || el.getAttribute("src"));
          collect(
            "audio[src], video[src], source[src], track[src], embed[src]",
            "media",
            (el) => (el as unknown as { src?: string }).src || el.getAttribute("src")
          );
          collect("object[data]", "object", (el) => el.getAttribute("data"));
          return { forms, subresources };
        }),
        config.navTimeoutMs,
        "audit_page DOM read",
        false
      )) as AuditDom;
    } catch (err) {
      const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
      throw new Error(`audit_page could not read the page's forms and subresources: ${detail}`, { cause: err });
    }
    const documentEntry = findDocument();
    const traffic = entry.traffic.map((e) => ({
      ...e,
      setCookies: entry.cookieMeta.get(e),
    }));
    return auditPagePure({
      url: entry.page.url(),
      traffic,
      dom,
      documentHeaders: documentEntry?.responseHeaders ?? null,
    });
  }

  /**
   * Core Web Vitals and load timing for a tab's current document,
   * collected in-page with buffered PerformanceObservers (plus a bounded
   * wait, so the call resolves even if an observer never fires) and
   * shaped by shapePerformanceMetrics in insight.ts. Read-only.
   */
  async performanceMetrics(tabId?: string) {
    const entry = this.tab(tabId);
    const evalPromise = entry.page.evaluate(async () => {
      interface RawResource {
        url: string;
        durationMs: number | null;
        transferSize: number | null;
        initiatorType: string | null;
        startTime: number;
      }
      const paint: { name: string; startTime: number }[] = [];
      let lcp: { startTime: number; element: { tag: string; id: string; className: string } | null } | null = null;
      // Individual entries, not running totals: CLS is the largest
      // session-window sum (computed in Node by shapePerformanceMetrics),
      // and observer/timeline dedupe needs start times.
      const shifts: { value: number; startTime: number; hadRecentInput: boolean }[] = [];
      const longs: { startTime: number; duration: number }[] = [];
      const resources: RawResource[] = [];
      let navigation: {
        ttfbMs: number | null;
        domContentLoadedMs: number | null;
        loadMs: number | null;
        transferSize: number | null;
        type: string | null;
      } | null = null;
      const observerRecords: { observer: PerformanceObserver; onEntry: (entry: PerformanceEntry) => void }[] = [];
      const observe = (type: string, onEntry: (entry: PerformanceEntry) => void): boolean => {
        try {
          const observer = new PerformanceObserver((list) => {
            list.getEntries().forEach(onEntry);
          });
          observer.observe({ type, buffered: true });
          observerRecords.push({ observer, onEntry });
          return true;
        } catch {
          return false;
        }
      };
      const numberOrNull = (value: unknown): number | null =>
        typeof value === "number" && Number.isFinite(value) ? value : null;
      observe("paint", (e) => {
        paint.push({ name: e.name, startTime: e.startTime });
      });
      const lcpElementOf = (e: PerformanceEntry): { tag: string; id: string; className: string } | null => {
        const el = (e as unknown as { element?: unknown }).element;
        if (el instanceof Element) {
          return {
            tag: el.tagName,
            id: el.id ?? "",
            className: typeof el.className === "string" ? el.className : "",
          };
        }
        return null;
      };
      observe("largest-contentful-paint", (e) => {
        lcp = { startTime: e.startTime, element: lcpElementOf(e) };
      });
      // Collection arrays are capped in-page DURING the window: a page
      // generating shifts/tasks/resources continuously must not grow
      // these without bound before Node ever sees a cap.
      const clsSupported = observe("layout-shift", (e) => {
        const shift = e as unknown as { value?: unknown; hadRecentInput?: unknown };
        if (typeof shift.value !== "number" || !Number.isFinite(shift.value)) return;
        if (shifts.length < 1000)
          shifts.push({ value: shift.value, startTime: e.startTime, hadRecentInput: shift.hadRecentInput === true });
      });
      const longtaskSupported = observe("longtask", (e) => {
        if (longs.length < 1000) longs.push({ startTime: e.startTime, duration: e.duration });
      });
      observe("resource", (e) => {
        if (resources.length >= 1000) return;
        const r = e as unknown as { transferSize?: unknown; initiatorType?: unknown };
        resources.push({
          url: e.name,
          durationMs: e.duration,
          transferSize: numberOrNull(r.transferSize),
          initiatorType: typeof r.initiatorType === "string" ? r.initiatorType : null,
          startTime: e.startTime,
        });
      });
      observe("navigation", (e) => {
        const nav = e as unknown as {
          responseStart?: unknown;
          domContentLoadedEventEnd?: unknown;
          loadEventEnd?: unknown;
          transferSize?: unknown;
          type?: unknown;
        };
        const positiveOrNull = (value: unknown): number | null => {
          const n = numberOrNull(value);
          return n !== null && n > 0 ? n : null;
        };
        navigation = {
          ttfbMs: positiveOrNull(nav.responseStart),
          domContentLoadedMs: positiveOrNull(nav.domContentLoadedEventEnd),
          loadMs: positiveOrNull(nav.loadEventEnd),
          transferSize: numberOrNull(nav.transferSize),
          type: typeof nav.type === "string" ? nav.type : null,
        };
      });
      // Buffered observer callbacks are delivered asynchronously; give
      // them a bounded window, then fall back to the performance timeline
      // entries for anything an observer never delivered. The wait is
      // what bounds the call when observers never fire at all.
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Drain entries still queued for delivery BEFORE disconnecting:
      // disconnect() alone discards them. takeRecords() hands them to the
      // same handlers the observer callback would have used.
      for (const { observer, onEntry } of observerRecords) {
        try {
          observer.takeRecords().forEach(onEntry);
        } catch {
          /* observer already gone */
        }
        observer.disconnect();
      }
      const byType = (type: string): PerformanceEntry[] => {
        try {
          return performance.getEntriesByType(type);
        } catch {
          return [];
        }
      };
      // Merge whatever the observers still did not deliver from the
      // timeline, deduped by each entry's identifying fields — a single
      // delivered entry must not suppress the rest of the timeline.
      const seenPaint = new Set(paint.map((p) => `${p.name}@${p.startTime}`));
      for (const e of byType("paint")) {
        const key = `${e.name}@${e.startTime}`;
        if (seenPaint.has(key)) continue;
        seenPaint.add(key);
        paint.push({ name: e.name, startTime: e.startTime });
      }
      if (lcp === null) {
        const entries = byType("largest-contentful-paint");
        const last = entries.at(-1);
        if (last) lcp = { startTime: last.startTime, element: lcpElementOf(last) };
      }
      if (clsSupported) {
        const seenShifts = new Set(shifts.map((s) => `${s.startTime}@${s.value}@${s.hadRecentInput}`));
        for (const e of byType("layout-shift")) {
          const shift = e as unknown as { value?: unknown; hadRecentInput?: unknown };
          if (typeof shift.value !== "number" || !Number.isFinite(shift.value)) continue;
          const hadRecentInput = shift.hadRecentInput === true;
          const key = `${e.startTime}@${shift.value}@${hadRecentInput}`;
          if (seenShifts.has(key)) continue;
          seenShifts.add(key);
          if (shifts.length < 1000) shifts.push({ value: shift.value, startTime: e.startTime, hadRecentInput });
        }
      }
      const seenLongs = new Set(longs.map((l) => `${l.startTime}@${l.duration}`));
      for (const e of byType("longtask")) {
        const key = `${e.startTime}@${e.duration}`;
        if (seenLongs.has(key)) continue;
        seenLongs.add(key);
        if (longs.length < 1000) longs.push({ startTime: e.startTime, duration: e.duration });
      }
      const seenResources = new Set(resources.map((r) => `${r.url}@${r.startTime}`));
      for (const e of byType("resource")) {
        const key = `${e.name}@${e.startTime}`;
        if (seenResources.has(key)) continue;
        seenResources.add(key);
        if (resources.length >= 1000) continue;
        const r = e as unknown as { transferSize?: unknown; initiatorType?: unknown; duration?: unknown };
        resources.push({
          url: e.name,
          durationMs: numberOrNull(r.duration),
          transferSize: numberOrNull(r.transferSize),
          initiatorType: typeof r.initiatorType === "string" ? r.initiatorType : null,
          startTime: e.startTime,
        });
      }
      if (navigation === null) {
        const entries = byType("navigation");
        const first = entries[0] as unknown as
          | {
              responseStart?: unknown;
              domContentLoadedEventEnd?: unknown;
              loadEventEnd?: unknown;
              transferSize?: unknown;
              type?: unknown;
            }
          | undefined;
        if (first) {
          const positiveOrNull = (value: unknown): number | null => {
            const n = numberOrNull(value);
            return n !== null && n > 0 ? n : null;
          };
          navigation = {
            ttfbMs: positiveOrNull(first.responseStart),
            domContentLoadedMs: positiveOrNull(first.domContentLoadedEventEnd),
            loadMs: positiveOrNull(first.loadEventEnd),
            transferSize: numberOrNull(first.transferSize),
            type: typeof first.type === "string" ? first.type : null,
          };
        }
      }
      const fcp = paint.find((p) => p.name === "first-contentful-paint");
      const memoryRaw = (performance as unknown as { memory?: Record<string, unknown> }).memory;
      return {
        url: location.href,
        navigation,
        paint: {
          fcpMs: fcp ? fcp.startTime : null,
          lcpMs: lcp ? lcp.startTime : null,
          lcpElement: lcp?.element ?? null,
        },
        // Individual shifts travel to Node, where clsFromShifts computes
        // the session-window maximum; `cls` stays the unsupported marker.
        layoutShifts: clsSupported ? shifts : undefined,
        cls: null,
        // Unsupported observer + no timeline entries means "unavailable"
        // (null counts), not a measured zero — like clsSupported above.
        longTasks:
          longtaskSupported || longs.length > 0
            ? {
                count: longs.length,
                totalMs: longs.reduce((sum, l) => sum + l.duration, 0),
              }
            : { count: null, totalMs: null },
        resources: resources.slice(0, 1000),
        resourceTotal: byType("resource").length || resources.length,
        memory: memoryRaw
          ? {
              usedJSHeapSize: numberOrNull(memoryRaw.usedJSHeapSize),
              totalJSHeapSize: numberOrNull(memoryRaw.totalJSHeapSize),
              jsHeapSizeLimit: numberOrNull(memoryRaw.jsHeapSizeLimit),
            }
          : null,
      };
    });
    void evalPromise.catch(() => {});
    const TIMED_OUT = Symbol("performanceTimedOut");
    let timer!: ReturnType<typeof setTimeout>;
    const result = await Promise.race([
      evalPromise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), 10000);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result === TIMED_OUT) {
      throw new Error(
        "performance_metrics timed out after 10000ms waiting for the page's performance timeline — " +
          "the page may be wedged; navigate or reload and try again"
      );
    }
    return shapePerformanceMetrics(result as unknown as RawPerformanceMetrics);
  }

  async analyzeTraffic(url: string, waitUntil: WaitUntil = "networkidle", settleMs = 1500, signal?: AbortSignal) {
    const entry = this.active();
    await assertUrlAllowed(url);
    return this.mutate(
      entry,
      async () => {
        this.resetTrafficLog(entry);
        let resp: Response | null = null;
        let timedOut = false;
        try {
          resp = await this.gotoGuarded(entry, url, waitUntil);
        } catch (err) {
          // A page that never goes quiet (long polling, analytics beacons)
          // times out waiting for networkidle. The traffic captured so far is
          // exactly what was asked for, so return it rather than nothing.
          if (!(err instanceof Error) || err.name !== "TimeoutError") throw err;
          timedOut = true;
        } finally {
          this.invalidateSnapshot(entry);
        }
        if (!timedOut) await entry.page.waitForTimeout(settleMs);
        // On a goto timeout `resp` was never assigned, but the document
        // response itself arrived and its status is in the traffic log (the
        // response listener sets it before headers) — report that instead
        // of null beside a request list that says otherwise.
        const documentStatus =
          resp?.status() ??
          [...entry.traffic]
            .reverse()
            .find(
              (e) =>
                e.resourceType.toLowerCase() === "document" &&
                e.status !== undefined &&
                (e.isMainFrame === true || e.url === truncateText(entry.page.url(), MAX_URL_BYTES))
            )?.status ??
          // Last resort: a frame-unknown document (isMainFrame undefined
          // when the frame was unavailable). An iframe's document
          // (isMainFrame === false) must never stand in for the main one.
          [...entry.traffic]
            .reverse()
            .find(
              (e) => e.resourceType.toLowerCase() === "document" && e.status !== undefined && e.isMainFrame !== false
            )?.status ??
          null;
        return {
          finalUrl: entry.page.url(),
          documentStatus,
          timedOut,
          requests: entry.traffic,
        };
      },
      signal
    );
  }

  // -------------------------------------------------------------------
  // Cookies / storage state. Registered only with ALLOW_COOKIES=true.
  // -------------------------------------------------------------------

  async setCookies(cookies: CookieInput[], signal?: AbortSignal) {
    // Through the storage-state lock (like save/load): a concurrent
    // load_state's setStorageState clears all cookies first, so an
    // unqueued addCookies reporting ok could be silently wiped (or land
    // mid-seed as a state matching neither call).
    return this.withStorageStateLock(async () => {
      await this.context.addCookies(cookies.map((c) => ({ ...c, path: c.path || "/" })));
      return { ok: true, count: cookies.length };
    }, signal);
  }

  async getCookies() {
    return this.withStorageStateLock(async () => this.context.cookies());
  }

  private withStorageStateLock<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // Execution-time abort check, like mutate(): a call cancelled while
    // queued behind the lock must not run when its turn comes.
    const guarded = async (): Promise<T> => {
      if (signal?.aborted) throw new Error("Cancelled by the client before it started");
      return op();
    };
    const run = this.storageStateQueue.then(guarded, guarded);
    this.storageStateQueue = run.catch(() => {});
    return run;
  }

  async saveState(): Promise<string> {
    // Serialized with loadState (see storageStateQueue): a snapshot taken
    // mid-restore could otherwise mix the cleared and seeded halves.
    return this.withStorageStateLock(async () => JSON.stringify(await this.context.storageState()));
  }

  /**
   * Read one origin's Web Storage (local or session) on a tab (default:
   * the active tab).`key` selects a single entry; without it, up to 200
   * entries are returned, values capped at 4096 chars and the whole
   * result bounded to MAX_RESPONSE_BYTES (see shapeStorageEntries).
   * Fails on an opaque origin (about:blank, data:) where storage does
   * not exist. Read-only: does not invalidate snapshot refs.
   */
  async getStorage(kind: StorageKind, opts: { key?: string; tabId?: string }) {
    const entry = this.tab(opts.tabId);
    const origin = storageOriginForUrl(entry.page.url());
    let raw: { origin: string; total: number; entries: [string, string][] };
    try {
      raw = await this.racePageTimeout(
        entry,
        entry.page.evaluate(
          (args: { kind: StorageKind; key?: string }) => {
            const store = args.kind === "local" ? window.localStorage : window.sessionStorage;
            // Entries cross back as [key, value] PAIRS, never as an object
            // built by assignment: entries["__proto__"] = "x" on a plain
            // object hits the inherited setter and silently drops the key.
            if (args.key !== undefined) {
              const value = store.getItem(args.key);
              // Sliced here only to bound what crosses back; Node caps at
              // 4096 chars when shaping.
              return {
                origin: location.origin,
                total: value === null ? 0 : 1,
                entries: value === null ? [] : [[args.key, value.slice(0, 8192)] as [string, string]],
              };
            }
            const entries: [string, string][] = [];
            for (let i = 0; i < store.length && i < 1000; i++) {
              const key = store.key(i);
              // Keys over 256 chars are dropped in-page (shapeStorageEntries
              // drops them too): a hostile origin's huge keys must not
              // cross back wholesale. `total` still counts them.
              if (key !== null && key.length <= 256) {
                entries.push([key, (store.getItem(key) ?? "").slice(0, 8192)]);
              }
            }
            return { origin: location.origin, total: store.length, entries };
          },
          { kind, key: opts.key }
        ),
        config.navTimeoutMs,
        "get_storage",
        false
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
      throw new Error(`Failed to read ${kind} storage at ${origin}: ${detail}`, { cause: err });
    }
    // fromEntries creates OWN properties, "__proto__" included.
    const entriesRecord = Object.fromEntries(raw.entries) as Record<string, string>;
    const shaped = shapeStorageEntries(entriesRecord, {
      ...(opts.key !== undefined ? { key: opts.key } : {}),
      total: opts.key !== undefined ? raw.total : Math.max(raw.total, raw.entries.length),
      maxBytes: config.maxResponseBytes,
    });
    return { origin: raw.origin, kind, ...shaped };
  }

  /**
   * Write to the active tab's current origin Web Storage, applied in
   * this order when combined: clear everything first, then set
   * `entries`, then remove `remove` keys (so a clear does not veto the
   * sets in the same call). The store is snapshotted in-page first and
   * restored on any failure (e.g. quota), so a failed call leaves the
   * store as it was rather than cleared-plus-partial. Queued behind the
   * tab's other mutations and invalidates snapshot refs like other
   * mutations, even though storage itself is not document structure:
   * page scripts may react to the change. Fails on an opaque origin.
   */
  setStorage(
    kind: StorageKind,
    opts: { entries?: Record<string, string>; remove?: string[]; clear?: boolean },
    signal?: AbortSignal
  ): Promise<{ ok: true; origin: string; total: number }> {
    const entryCount = Object.keys(opts.entries ?? {}).length;
    if (entryCount > 50) throw new Error(`set_storage: \`entries\` has ${entryCount} keys (max 50)`);
    if ((opts.remove?.length ?? 0) > 50) {
      throw new Error(`set_storage: \`remove\` has ${opts.remove?.length} keys (max 50)`);
    }
    const entry = this.active();
    return this.mutate(
      entry,
      async () => {
        // The origin is read at EXECUTION time: a navigation queued ahead
        // of this write must be the page actually written to (and named
        // in any error), not the page showing when the call was issued.
        const origin = storageOriginForUrl(entry.page.url());
        try {
          const result = await this.racePageTimeout(
            entry,
            entry.page.evaluate(
              (args: { kind: StorageKind; entries: [string, string][]; remove: string[]; clear: boolean }) => {
                const store = args.kind === "local" ? window.localStorage : window.sessionStorage;
                // Snapshot first (pairs, like getStorage): on any failure
                // below, restore the store exactly as it was instead of
                // leaving it cleared with a partial prefix applied.
                const backup: [string, string][] = [];
                for (let i = 0; i < store.length; i++) {
                  const key = store.key(i);
                  if (key !== null) backup.push([key, store.getItem(key) ?? ""]);
                }
                try {
                  if (args.clear) store.clear();
                  for (const [key, value] of args.entries) store.setItem(key, value);
                  for (const key of args.remove) store.removeItem(key);
                } catch (err) {
                  try {
                    store.clear();
                    for (const [key, value] of backup) store.setItem(key, value);
                  } catch {
                    /* best-effort rollback; the original error is reported */
                  }
                  throw err;
                }
                return { origin: location.origin, total: store.length };
              },
              {
                kind,
                // Pairs, so a "__proto__" entry key survives the trip into
                // the page (Object.entries includes own keys; the page reads
                // the array positionally).
                entries: Object.entries(opts.entries ?? {}),
                remove: opts.remove ?? [],
                clear: opts.clear ?? false,
              }
            ),
            config.evalTimeoutMs,
            "set_storage",
            true
          );
          return { ok: true as const, origin: result.origin, total: result.total };
        } catch (err) {
          const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
          throw new Error(`Failed to write ${kind} storage at ${origin}: ${detail}`, { cause: err });
        } finally {
          this.invalidateSnapshot(entry);
        }
      },
      signal
    );
  }

  /**
   * Restore a save_state string: cookies AND per-origin localStorage,
   * via BrowserContext.setStorageState (Playwright 1.65) on this live,
   * CDP-connected context. Two properties of that API shape the call:
   *
   *  - It REPLACES state rather than merging: it clears the context's
   *    cookies (and cache, and tracked origins' storage) before applying
   *    the given state. That is what "restore" means, and it is also why
   *    the input is fully validated first (parseStorageStateJson) — a
   *    shape error must surface before anything is cleared.
   *  - It seeds each origin's localStorage from a temporary page it opens
   *    in this context, navigating that page to the origin behind a
   *    request interceptor that fulfills with an empty document — so no
   *    request ever reaches the network for it, and the SSRF guard is not
   *    bypassed (there is nothing to guard: nothing is fetched). Open
   *    tabs are not navigated or closed. The temporary page would
   *    otherwise be adopted as a tab by installPopupHandler (and could be
   *    closed by the MAX_TABS check mid-restore), so pages appearing
   *    while the restore runs are parked and adopted afterwards if they
   *    are still open (see adoptPopup/loadState below).
   */
  async loadState(
    json: string,
    signal?: AbortSignal
  ): Promise<{ ok: true; cookies: number; origins: number; localStorageEntries: number }> {
    const state = parseStorageStateJson(json);
    // Serialized against other restores/saves (see storageStateQueue):
    // setStorageState clears then seeds across several awaits, and two
    // concurrent calls could interleave into state matching neither.
    return this.withStorageStateLock(async () => {
      this.stateRestoreDepth++;
      try {
        await this.context.setStorageState(state as unknown as Parameters<BrowserContext["setStorageState"]>[0]);
      } catch (err) {
        const detail = err instanceof Error ? err.message.split("\n")[0].slice(0, 300) : String(err);
        throw new Error(`load_state could not restore the storage state: ${detail}`, { cause: err });
      } finally {
        this.stateRestoreDepth--;
        const parked = this.stateRestorePages;
        this.stateRestorePages = [];
        for (const page of parked) {
          if (!page.isClosed() && !this.ownPages.has(page) && this.findTabIdByPage(page) === undefined) {
            this.adoptPopup(page);
          }
        }
      }
      return {
        ok: true as const,
        cookies: state.cookies.length,
        origins: state.origins.length,
        localStorageEntries: state.origins.reduce((sum, o) => sum + o.localStorage.length, 0),
      };
    }, signal);
  }

  // -------------------------------------------------------------------
  // Session activity log (get_session_log). Recorded by the registerTool
  // wrapper in tools.ts; lives and dies with this session.
  // -------------------------------------------------------------------

  recordSessionLog(entry: Omit<SessionLogEntry, "id" | "ts">): void {
    this.sessionLog.record(entry);
  }

  getSessionLog(query: SessionLogQuery): { entries: SessionLogEntry[] } {
    return { entries: this.sessionLog.query(query) };
  }

  // -------------------------------------------------------------------
  // Persisted profiles (save_profile/load_profile/list_profiles/
  // delete_profile). Registered only with ALLOW_COOKIES + PROFILE_DIR
  // (tools.ts); the store is src/profiles.ts, the restore is loadState.
  // -------------------------------------------------------------------

  private profileOpts(): ProfileStoreOptions {
    if (!config.profileDir) {
      throw new Error("Profiles are not configured — set PROFILE_DIR to enable save_profile/load_profile");
    }
    return { dir: config.profileDir, maxProfiles: config.maxProfiles, maxProfileBytes: config.maxProfileBytes };
  }

  async saveProfile(name: string, signal?: AbortSignal) {
    const json = await this.saveState();
    const info = await saveProfileToDisk(this.profileOpts(), name, json, signal);
    return { ok: true as const, ...info };
  }

  async loadProfile(name: string, signal?: AbortSignal) {
    const { json } = await loadProfileFromDisk(this.profileOpts(), name);
    const restored = await this.loadState(json, signal);
    return { name, ...restored };
  }

  async listProfiles() {
    return listProfilesFromDisk(this.profileOpts());
  }

  async deleteProfile(name: string, signal?: AbortSignal) {
    await deleteProfileFromDisk(this.profileOpts(), name, signal);
    return { ok: true as const, name, deleted: true as const };
  }

  // -------------------------------------------------------------------
  // Crawl (crawl-site). A bounded breadth-first crawl in its own
  // temporary tab: every load goes through assertUrlAllowed + the guarded
  // navigation the `navigate` tool uses, links are collected in-page with
  // a fixed function and normalized by src/crawl.ts, and robots.txt is
  // loaded through the same tab once per origin. The caller's active tab
  // and its snapshot refs are never touched. Like `navigate`, crawling
  // executes page scripts on every page visited.
  // -------------------------------------------------------------------

  /** Links on one page, in document order, capped in-page so a link farm
   * cannot ship thousands of URLs back to Node. */
  private async collectPageLinks(entry: PageEntry, timeoutMs: number = config.navTimeoutMs): Promise<string[]> {
    // Over-long hrefs are DROPPED here (length filter), not sliced: a
    // sliced-to-8192 href would pass normalizeCrawlUrl's length check as
    // a mutilated URL that was never the page's link. The caps travel as
    // evaluate arguments (the in-page function cannot close over Node
    // constants), so the literals stay in step with crawl.ts by construction.
    const hrefs = (await this.racePageTimeout(
      entry,
      entry.page.evaluate(
        (limits: { maxLinks: number; maxUrlLength: number }) =>
          Array.from(document.querySelectorAll("a[href]"))
            .slice(0, limits.maxLinks)
            .map((a) => (a as HTMLAnchorElement).href)
            .filter((href) => typeof href === "string" && href !== "" && href.length <= limits.maxUrlLength),
        { maxLinks: MAX_CRAWL_LINKS_PER_PAGE, maxUrlLength: MAX_CRAWL_URL_LENGTH }
      ),
      timeoutMs,
      "crawl link collection",
      false
    )) as string[];
    return hrefs;
  }

  async crawlSite(input: CrawlInput, hooks: CrawlHooks = {}): Promise<CrawlResult> {
    const startedAt = Date.now();
    const maxPages = input.maxPages ?? 10;
    const maxDepth = input.maxDepth ?? 2;
    const sameOrigin = input.sameOrigin ?? true;
    const extract = input.extract ?? "metadata";
    const maxCharsPerPage = input.maxCharsPerPage ?? 2000;
    const respectRobots = input.respectRobots ?? true;
    const waitUntil = input.waitUntil ?? "domcontentloaded";
    const delayMs = input.delayMs ?? 250;
    const timeBudgetMs = input.timeBudgetMs ?? 60000;

    const include = compileCrawlPatterns(input.include);
    const exclude = compileCrawlPatterns(input.exclude);

    const startUrl = normalizeCrawlUrl(input.url);
    if (startUrl === null) {
      throw new Error(
        `Invalid crawl start URL ${JSON.stringify(truncateChars(input.url, 200))} — must be an absolute http(s) URL`
      );
    }
    await assertUrlAllowed(startUrl);
    if (this.pages.size + this.pendingOwnPages >= config.maxTabs) {
      throw new Error(
        `Session is at MAX_TABS (${config.maxTabs}) — crawl needs one free tab for its temporary tab, close a tab first`
      );
    }

    const deadline = startedAt + timeBudgetMs;
    // The start URL is seeded unconditionally: include/exclude filter
    // DISCOVERED links (frontier.consider), never the page the caller
    // explicitly named as the crawl's starting point.
    const frontier = new CrawlFrontier(startUrl, { sameOrigin, include, exclude });
    const skipped = { robots: 0, filtered: 0, duplicate: 0, offsite: 0, nonHtml: 0, limit: 0 };
    const pages: CrawlPageRecord[] = [];
    let stoppedBy: CrawlStoppedBy = "done";
    let aborted = false;
    let robotsFetched = 0;
    let robotsRulesApplied = false;

    const prettyBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value, null, 2), "utf8");
    // Bytes reserved in size estimates for what is only known later:
    // the final stoppedBy word, skipped-counter digits after link
    // consideration, and durationMs digits at return time.
    const SIZE_GUARD_MARGIN = 64;
    const remainingMs = (): number => Math.max(1, deadline - Date.now());
    // Mutable so the final size verification can shrink it too: a long
    // startUrl alone (up to the 8192 schema cap) must not bust a small
    // MAX_RESPONSE_BYTES after every record field has been halved.
    let resultStartUrl = truncateChars(startUrl, 4096);
    const buildResult = (recorded: CrawlPageRecord[], by: CrawlStoppedBy): CrawlResult => ({
      startUrl: resultStartUrl,
      pages: recorded,
      crawled: recorded.length,
      skipped: { ...skipped },
      stoppedBy: by,
      robots: { fetched: robotsFetched, rulesApplied: robotsRulesApplied },
      durationMs: Date.now() - startedAt,
    });

    // The crawl's own temporary tab. It is registered like any tab (so
    // popups it opens are adopted and the cap counts it) but never made
    // active, and it is removed and closed in the finally below.
    const page = await this.openPage();
    let tempTabId: string | undefined;
    let tempEntry: PageEntry | undefined;
    let crawlAbortHandler: (() => void) | undefined;
    try {
      await this.guardPage(page);
      if (this.pages.size >= config.maxTabs) {
        throw new Error(
          `Session is at MAX_TABS (${config.maxTabs}) — crawl needs one free tab for its temporary tab, close a tab first`
        );
      }
      tempTabId = this.registerPage(page);
      tempEntry = this.pages.get(tempTabId);
      if (tempEntry === undefined) throw new Error("crawl: could not register its temporary tab");
      const entry = tempEntry;
      const tabId = tempTabId;

      const isStopped = (): boolean => hooks.signal?.aborted === true || this.closed || this.pages.get(tabId) !== entry;

      // An abort must interrupt an in-flight load, not just be noticed
      // between pages: closing the temp page rejects the pending goto /
      // extraction, and the loop's isStopped checks then fail the crawl.
      crawlAbortHandler = (): void => {
        entry.page.close().catch(() => {});
      };
      hooks.signal?.addEventListener("abort", crawlAbortHandler, { once: true });

      const notifyProgress = async (message: string): Promise<void> => {
        if (hooks.onProgress === undefined) return;
        // Raced against a short bound: a wedged-but-connected client's
        // sendNotification must not stall the crawl past its budget.
        let timer!: ReturnType<typeof setTimeout>;
        try {
          await Promise.race([
            hooks.onProgress(pages.length, maxPages, truncateChars(message, 200)),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, Math.min(1000, remainingMs()));
            }),
          ]);
        } catch {
          /* a dead progress channel must not kill the crawl */
        } finally {
          clearTimeout(timer);
        }
      };

      /** Sleep in short slices so an abort, a session close, or the time
       * budget is noticed promptly instead of after the full delay. */
      const sleepPolite = async (ms: number): Promise<void> => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (isStopped() || Date.now() >= deadline) return;
          await new Promise((resolve) => setTimeout(resolve, Math.min(50, end - Date.now())));
        }
      };

      // robots.txt per origin, loaded through this same guarded tab. A
      // missing or failing robots.txt (blocked, unreachable, non-200)
      // means allowed; `fetched` counts origins whose robots.txt load
      // completed with an HTTP response.
      interface RobotsInfo {
        file: RobotsFile | null;
        /** Winning rules selected ONCE per origin at load time (the
         * per-URL check below does not re-select/recompile per URL). */
        rules?: readonly RobotsRule[];
        crawlDelaySeconds?: number;
      }
      const robotsByOrigin = new Map<string, RobotsInfo>();
      const ensureRobots = async (origin: string): Promise<RobotsInfo> => {
        const cached = robotsByOrigin.get(origin);
        if (cached) return cached;
        const info: RobotsInfo = { file: null };
        try {
          const robotsUrl = `${origin}/robots.txt`;
          await assertUrlAllowed(robotsUrl);
          const loaded = await this.mutate(entry, async () => {
            const resp = await this.gotoGuarded(entry, robotsUrl, "domcontentloaded", remainingMs());
            if (!resp) return null;
            // Bounded by the crawl's remaining budget: a robots.txt that
            // streams forever must not hang the crawl's mutation queue
            // past its own time budget. Timeout (or an event-stream)
            // reads as an empty body -> status still counts as fetched,
            // no rules apply.
            const contentType = resp.headers()["content-type"] ?? "";
            const buf = /text\/event-stream/i.test(contentType)
              ? Buffer.alloc(0)
              : ((await responseBodyWithTimeout(resp, remainingMs()).catch(() => Buffer.alloc(0))) ?? Buffer.alloc(0));
            return { status: resp.status(), body: buf.subarray(0, 65536).toString("utf8") };
          });
          if (loaded !== null) {
            robotsFetched++;
            if (loaded.status === 200) {
              info.file = parseRobots(loaded.body);
              const selected = selectRobotsRules(info.file);
              info.rules = selected.rules;
              if (selected.rules.length > 0) robotsRulesApplied = true;
              if (selected.crawlDelaySeconds !== undefined) info.crawlDelaySeconds = selected.crawlDelaySeconds;
            }
          }
        } catch {
          info.file = null; // failing robots.txt means allowed
        }
        robotsByOrigin.set(origin, info);
        return info;
      };

      let visits = 0;
      await notifyProgress(`Crawling ${startUrl}`);
      while (frontier.queue.length > 0) {
        if (isStopped()) {
          aborted = true;
          break;
        }
        if (Date.now() >= deadline) {
          stoppedBy = "timeBudget";
          break;
        }
        if (pages.length >= maxPages) {
          stoppedBy = "maxPages";
          break;
        }
        const item = frontier.next() as CrawlFrontierItem;
        let origin: string;
        try {
          origin = new URL(item.url).origin;
        } catch {
          continue; // normalized URLs always parse; belt and braces
        }

        if (respectRobots) {
          const robots = await ensureRobots(origin);
          if (isStopped()) {
            aborted = true;
            break;
          }
          if (robots.file !== null && robots.rules !== undefined) {
            let pathWithQuery = item.url;
            try {
              const parsed = new URL(item.url);
              pathWithQuery = `${parsed.pathname}${parsed.search}`;
            } catch {
              /* normalized URLs always parse */
            }
            if (!robotsAllows(robots.rules, pathWithQuery)) {
              skipped.robots++;
              continue;
            }
          }
          if (visits > 0) {
            await sleepPolite(effectiveCrawlDelayMs(delayMs, robots.crawlDelaySeconds));
          }
        } else if (visits > 0) {
          await sleepPolite(delayMs);
        }
        if (isStopped()) {
          aborted = true;
          break;
        }
        if (Date.now() >= deadline) {
          stoppedBy = "timeBudget";
          break;
        }

        visits++;
        let status: number | null = null;
        let title = "";
        let contentType: string | null = null;
        let finalUrl = item.url;
        let error: string | undefined;
        let content: string | undefined;
        let metadata: PageMetadata | undefined;
        let rawLinks: string[] = [];
        let parsedAsHtml = false;
        // Traffic-id baseline for THIS visit, set inside the mutation
        // just before goto: a partial-response status may only come
        // from document entries this visit created — never the previous
        // page still showing in the temp tab (whose 200 would otherwise
        // be misreported as this page's status when its load is refused
        // before it starts).
        let visitBaselineId = -1;
        try {
          await assertUrlAllowed(item.url);
          await this.mutate(entry, async () => {
            visitBaselineId = entry.counter;
            const resp = await this.gotoGuarded(entry, item.url, waitUntil, remainingMs());
            finalUrl = entry.page.url();
            status = resp?.status() ?? null;
            contentType = resp?.headers()["content-type"] ?? null;
            title = truncateChars(await this.boundedTitle(entry), 1024);
            if (!isHtmlContentType(contentType)) return;
            parsedAsHtml = true;
            if (extract === "metadata") {
              // Extraction failure (e.g. the page navigated itself,
              // destroying the evaluate context) must not fail a page
              // that loaded fine: metadata stays absent, and link
              // collection below still runs on the now-current page —
              // unlike text/markdown, which already swallow theirs.
              metadata = await this.readMetadata(entry, Math.min(config.navTimeoutMs, remainingMs())).catch(
                () => undefined
              );
            } else if (extract === "text") {
              const text = await this.racePageTimeout(
                entry,
                entry.page.locator("body").innerText(),
                Math.min(config.navTimeoutMs, remainingMs()),
                "crawl text extraction",
                false
              ).catch(() => "");
              content = truncateChars(normalizeWhitespace(text), maxCharsPerPage);
            } else if (extract === "markdown") {
              const html = await this.racePageTimeout(
                entry,
                entry.page.locator("body").innerHTML(),
                Math.min(config.navTimeoutMs, remainingMs()),
                "crawl markdown extraction",
                false
              ).catch(() => "");
              content = truncateChars(htmlToMarkdown(html), maxCharsPerPage);
            }
            rawLinks = await this.collectPageLinks(entry, Math.min(config.navTimeoutMs, remainingMs())).catch(() => []);
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
          error = cleanCrawlError(detail);
          // Adopt the tab's current URL only when THIS visit committed (a
          // response arrived or a baseline document entry has a status):
          // a link refused by the pre-check before any navigation keeps
          // the attempted URL, never the previous page (or robots.txt)
          // still showing in the temp tab, and a guard-blocked goto keeps
          // it too instead of reporting the chrome-error: page.
          const visitCommitted =
            status !== null ||
            (visitBaselineId >= 0 &&
              entry.traffic.some(
                (e) => e.id > visitBaselineId && e.resourceType.toLowerCase() === "document" && e.status !== undefined
              ));
          if (visitCommitted) {
            try {
              const current = entry.page.url();
              if (!current.startsWith("chrome-error:")) finalUrl = current;
            } catch {
              /* page already gone */
            }
          }
          // A goto that times out AFTER response headers arrived still
          // has a status in the traffic log (the response listener sets
          // it): report it instead of null beside a failure that claims
          // no response ever came.
          if (status === null && visitBaselineId >= 0) {
            const visitDocs = entry.traffic.filter(
              (e) =>
                e.id > visitBaselineId &&
                e.resourceType.toLowerCase() === "document" &&
                e.status !== undefined &&
                (e.url === truncateText(finalUrl, MAX_URL_BYTES) || e.url === truncateText(item.url, MAX_URL_BYTES))
            );
            const doc = visitDocs.at(-1);
            if (doc !== undefined) {
              status = doc.status ?? null;
              contentType ??= doc.mimeType ?? doc.responseHeaders?.["content-type"] ?? null;
            }
          }
        }
        if (error === undefined && !parsedAsHtml) skipped.nonHtml++;
        const normalizedLinks: string[] = [];
        if (parsedAsHtml) {
          for (const raw of rawLinks) {
            const normalized = normalizeCrawlUrl(raw, finalUrl);
            if (normalized !== null) normalizedLinks.push(normalized);
          }
        }
        const record: CrawlPageRecord = {
          url: truncateChars(item.url, 4096),
          finalUrl: truncateChars(finalUrl, 4096),
          depth: item.depth,
          status,
          title,
          contentType: contentType !== null ? truncateChars(contentType, 500) : null,
          links: normalizedLinks.length,
          ...(content !== undefined ? { content } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
          ...(error !== undefined ? { error } : {}),
        };

        // The response-size bound: stop BEFORE recording a page that
        // would push the pretty-printed result over MAX_RESPONSE_BYTES,
        // so the JSON the model receives is always complete. The estimate
        // uses the longest stoppedBy word plus a margin for the counters
        // and duration known only later; the final result is re-verified
        // below before returning. (The FIRST page is always recorded —
        // dropping it would hide the crawl's start — but if that single
        // record alone exceeds a small cap, its large fields are shrunk
        // at final verification instead of letting the outer truncation
        // cut the JSON mid-string.)
        if (
          pages.length > 0 &&
          prettyBytes(buildResult([...pages, record], "responseSize")) >
            Math.max(0, config.maxResponseBytes - SIZE_GUARD_MARGIN)
        ) {
          stoppedBy = "responseSize";
          break;
        }
        pages.push(record);
        await notifyProgress(`Crawled ${record.finalUrl} (${pages.length}/${maxPages})`);

        if (item.depth < maxDepth && parsedAsHtml) {
          // Links were resolved against finalUrl: if the start page
          // redirected (http→https, cross-host), adopt the final URL as
          // the frontier's origin basis before judging them.
          if (item.depth === 0) {
            const normalizedFinal = normalizeCrawlUrl(finalUrl);
            if (normalizedFinal !== null) frontier.rebase(normalizedFinal);
          }
          for (const link of normalizedLinks) {
            const decision = frontier.consider(link, item.depth);
            if (decision === "duplicate") skipped.duplicate++;
            else if (decision === "offsite") skipped.offsite++;
            else if (decision === "filtered") skipped.filtered++;
            else if (decision === "limit") skipped.limit++;
          }
        }
      }

      // Checked again here: a tab closed while the last queued page was
      // loading leaves nothing to visit, so the loop's checks never see it.
      if (aborted || isStopped()) {
        throw new Error("Crawl aborted — the client disconnected or the session closed");
      }
      if (stoppedBy === "maxPages") {
        // URLs still queued when the page cap stopped the crawl.
        skipped.limit += frontier.queue.length;
      }
      // Final size re-verification with the real counters/stoppedBy/
      // duration in place: drop trailing records (keeping at least the
      // first page) rather than hand the caller a result the outer
      // truncation would cut mid-JSON. If the FIRST record alone still
      // exceeds a small cap, shrink it (drop content/metadata, then
      // halve its long string fields) until it fits or only the bare
      // skeleton remains.
      while (prettyBytes(buildResult(pages, stoppedBy)) > Math.max(0, config.maxResponseBytes - SIZE_GUARD_MARGIN)) {
        if (pages.length > 1) {
          pages.pop();
          stoppedBy = "responseSize";
          continue;
        }
        const first = pages[0];
        if (first === undefined) break;
        if (first.content !== undefined) {
          delete first.content;
          continue;
        }
        if (first.metadata !== undefined) {
          delete first.metadata;
          continue;
        }
        const longField = (value: string | null | undefined): boolean =>
          value !== null && value !== undefined && value.length > 50;
        if (
          longField(first.url) ||
          longField(first.finalUrl) ||
          longField(first.title) ||
          longField(first.error) ||
          longField(first.contentType) ||
          longField(resultStartUrl)
        ) {
          const halve = (value: string): string => truncateChars(value, Math.max(50, Math.floor(value.length / 2)));
          first.url = halve(first.url);
          first.finalUrl = halve(first.finalUrl);
          first.title = halve(first.title);
          if (first.error !== undefined) first.error = halve(first.error);
          if (first.contentType !== null) first.contentType = halve(first.contentType);
          resultStartUrl = halve(resultStartUrl);
          continue;
        }
        break;
      }
      return buildResult(pages, stoppedBy);
    } finally {
      if (crawlAbortHandler !== undefined) hooks.signal?.removeEventListener("abort", crawlAbortHandler);
      if (tempTabId !== undefined) {
        // Mirror closeTab's teardown: a concurrent switch_tab/wait on this
        // temp tab must settle promptly, and its geolocation grant must be
        // released — deleting the entry first would make onPageClosed
        // early-return and strand both for the session's life.
        if (tempEntry !== undefined) {
          tempEntry.tabClosing = true;
          this.failTrafficWaiters(tempEntry, new Error("Tab closed while waiting for a response"));
          if (tempEntry.geoGrantedOrigin !== undefined) {
            this.forgetGeolocationGrant(tempEntry);
            await this.clearGeolocationPermissionsIfUnused();
          }
        }
        this.pages.delete(tempTabId);
        if (this.activeTabId === tempTabId) {
          this.activeTabId = this.pages.keys().next().value ?? "";
        }
      }
      await (tempEntry?.page ?? page).close().catch(() => {});
    }
  }

  // -------------------------------------------------------------------
  // Downloads / uploads
  // -------------------------------------------------------------------

  /** The most recently downloaded file in a tab (default: active), as
   * base64 — or `{error, sizeBytes}` if it was over MAX_DOWNLOAD_BYTES. */
  async downloadFile(
    tabId?: string
  ): Promise<
    | { filename: string; sizeBytes: number; contentBase64: string }
    | { error: string; filename: string; sizeBytes: number }
  > {
    const entry = this.tab(tabId);
    // A download the page just triggered may not have REGISTERED yet (the
    // download event vs. the click that triggered it resolve in either
    // order): give a just-triggered download a short bounded grace to
    // appear in pendingDownloads/downloads before falling back to the
    // previous record. Bounded: a download that never ends must not hang
    // the tool.
    if (entry.pendingDownloads.size === 0) {
      const recordedAtEntry = entry.downloads.length;
      const graceDeadline = Date.now() + 250;
      while (
        Date.now() < graceDeadline &&
        entry.pendingDownloads.size === 0 &&
        entry.downloads.length === recordedAtEntry
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    // A download the page just triggered may still be saving; "the most
    // recent download" must not silently mean the one before it. The
    // wait is NAV_TIMEOUT_MS plus a short settle grace: a save's own
    // bound is also NAV_TIMEOUT_MS from when the download STARTED
    // (before this call), so its cancel+record tail can land just past
    // an exactly-equal deadline — the grace lets that outcome (the
    // file, or its failure record) be reported instead of a generic
    // still-in-progress error racing it by milliseconds.
    const deadline = Date.now() + config.navTimeoutMs + 1000;
    while (entry.pendingDownloads.size > 0) {
      let timer!: ReturnType<typeof setTimeout>;
      const timedOut = await Promise.race([
        Promise.all(entry.pendingDownloads).then(() => false),
        new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), deadline - Date.now()))),
      ]);
      clearTimeout(timer);
      if (timedOut) throw new Error(`A download in this tab is still in progress after ${config.navTimeoutMs}ms`);
    }
    const record = entry.downloads.at(-1);
    if (!record) {
      throw new Error("No downloads recorded for this tab");
    }
    if (record.path === undefined) {
      return {
        error: record.error ?? `Download exceeds MAX_DOWNLOAD_BYTES (${config.maxDownloadBytes} bytes)`,
        filename: record.filename,
        sizeBytes: record.sizeBytes,
      };
    }
    const buf = await fsp.readFile(record.path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      throw new Error("That download is no longer available (evicted by MAX_DOWNLOADS)");
    });
    metrics.downloadBytes.inc({}, buf.length);
    return { filename: record.filename, sizeBytes: record.sizeBytes, contentBase64: buf.toString("base64") };
  }

  /** Upload one or more in-memory files into an `<input type=file>`
   * identified by a ref on the active tab. */
  async upload(opts: {
    ref: string;
    files: { name: string; contentBase64: string; mimeType?: string }[];
    signal?: AbortSignal;
  }): Promise<{ ok: true; count: number; totalBytes: number }> {
    // Decode incrementally: pre-check each file's decoded-size estimate
    // (3/4 of its base64 length) against the remaining budget BEFORE
    // decoding it, and stop the moment the cumulative total busts — an
    // over-limit request must not allocate every file's decoded payload
    // before the cap is enforced.
    const buffers: { name: string; mimeType: string; buffer: Buffer }[] = [];
    let totalBytes = 0;
    for (const f of opts.files) {
      // Exact decoded length: 3 bytes per 4 base64 chars, minus the
      // trailing `=` padding — ceil(len*3/4) alone overstates by up to 2
      // bytes and falsely rejects a payload exactly at the cap.
      const padding = f.contentBase64.endsWith("==") ? 2 : f.contentBase64.endsWith("=") ? 1 : 0;
      const estimated = Math.max(0, Math.floor((f.contentBase64.length * 3) / 4) - padding);
      if (totalBytes + estimated > config.maxUploadTotalBytes) {
        throw new Error(
          `Upload exceeds MAX_UPLOAD_TOTAL_BYTES (${config.maxUploadTotalBytes} bytes): ${totalBytes + estimated} bytes`
        );
      }
      const buffer = Buffer.from(f.contentBase64, "base64");
      totalBytes += buffer.length;
      if (totalBytes > config.maxUploadTotalBytes) {
        throw new Error(
          `Upload exceeds MAX_UPLOAD_TOTAL_BYTES (${config.maxUploadTotalBytes} bytes): ${totalBytes} bytes`
        );
      }
      buffers.push({ name: f.name, mimeType: f.mimeType ?? "application/octet-stream", buffer });
    }
    await this.withRef(opts.ref, (locator) => locator.setInputFiles(buffers), false, opts.signal);
    return { ok: true, count: opts.files.length, totalBytes };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.pages.values()) {
      this.failTrafficWaiters(entry, new Error("Session closed while waiting for a response"));
    }
    // Let in-flight download saves settle (they are bounded by the saveAs
    // timeout) before the context closes and the temp dir is removed, so
    // a save cannot race the removal and recreate an orphaned dir/file.
    await Promise.allSettled([...this.pages.values()].flatMap((entry) => [...entry.pendingDownloads]));
    await this.context.close().catch(() => {});
    await fsp.rm(this.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export type Session = BrowserSession;

/** Binary payloads are returned base64-encoded inside a JSON-RPC message;
 * refuse ones that would blow well past what a client can take. */
function assertBinarySize(buf: Buffer, what: string): void {
  if (buf.length > config.maxDownloadBytes) {
    throw new Error(`${what} is ${buf.length} bytes, over MAX_DOWNLOAD_BYTES (${config.maxDownloadBytes})`);
  }
}

export function summarize(entries: TrafficEntry[]): TrafficSummary {
  const byResourceType: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const domains = new Set<string>();
  let totalBytes = 0;
  let unknownSizeCount = 0;
  const failures: { url: string; failure: string }[] = [];

  for (const e of entries) {
    byResourceType[e.resourceType] = (byResourceType[e.resourceType] ?? 0) + 1;
    if (e.status !== undefined) byStatus[String(e.status)] = (byStatus[String(e.status)] ?? 0) + 1;
    if (e.sizeBytes !== undefined) totalBytes += e.sizeBytes;
    else if (e.status !== undefined) unknownSizeCount++;
    if (e.failure && failures.length < MAX_SUMMARY_FAILURES) failures.push({ url: e.url, failure: e.failure });
    try {
      const { hostname } = new URL(e.url);
      if (hostname) domains.add(hostname);
    } catch {
      /* truncated or otherwise unparseable URL */
    }
  }

  return {
    totalRequests: entries.length,
    byResourceType,
    byStatus,
    totalBytes,
    // true means totalBytes is a floor, not exact — some responses' size
    // couldn't be determined.
    totalBytesIsPartial: unknownSizeCount > 0,
    domains: [...domains].sort().slice(0, MAX_SUMMARY_DOMAINS),
    failures,
  };
}

// ---------------------------------------------------------------------------
// Per-session registry
// ---------------------------------------------------------------------------

const sessions = new Map<string, BrowserSession>();
const pendingCreation = new Map<string, Promise<BrowserSession>>();
// Ids whose session is being torn down, REFCOUNTED: two concurrent closes
// of one id (reaper transport.close racing a client DELETE) must not let
// the second caller's early return clear the marker while the first close
// is still running — a getSession in that window would resurrect a session
// for a transport that already closed. A tool call still in flight for a
// closing id must not quietly create a replacement nothing would close.
const closingCounts = new Map<string, number>();

function isClosing(sessionId: string): boolean {
  return (closingCounts.get(sessionId) ?? 0) > 0;
}

async function createSession(sessionId: string): Promise<BrowserSession> {
  const session = await BrowserSession.create(sessionId, await getBrowser());
  if (isClosing(sessionId)) {
    await session.close();
    throw new Error("Session is closing");
  }
  sessions.set(sessionId, session);
  return session;
}

/** The session object for `sessionId` if one has been created, without
 * creating one — the tool wrapper uses it to record the session log
 * against the session the call actually ran in. */
export function peekSession(sessionId: string): Session | undefined {
  return sessions.get(sessionId);
}

export function getSession(sessionId: string): Promise<Session> {
  if (isClosing(sessionId)) return Promise.reject(new Error("Session is closing"));
  const existing = sessions.get(sessionId);
  // Usable only on the connection it was created on: after the backend
  // restarts, a browser is connected again but this session's context
  // belonged to the old one.
  if (existing && existing.browser === sharedBrowser && isBrowserConnected()) return Promise.resolve(existing);
  // Everything from here to a usable session is one promise, registered
  // before the first await: concurrent tool calls for the same session id
  // share it instead of racing to open two contexts, and closeSession()
  // can wait for it instead of missing a session that is half made.
  let pending = pendingCreation.get(sessionId);
  if (!pending) {
    pending = (async () => {
      // The shared browser dropped since this session's context was
      // created, so that context is dead. Drop it and build a fresh one
      // against the reconnected (or about to be reconnected) browser.
      if (existing && sessions.get(sessionId) === existing) {
        sessions.delete(sessionId);
        await existing.close();
      }
      return createSession(sessionId);
    })().finally(() => pendingCreation.delete(sessionId));
    pendingCreation.set(sessionId, pending);
  }
  return pending;
}

export async function closeSession(sessionId: string): Promise<void> {
  closingCounts.set(sessionId, (closingCounts.get(sessionId) ?? 0) + 1);
  try {
    // A session still being created would otherwise outlive its MCP session.
    await pendingCreation.get(sessionId)?.catch(() => {});
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    await session.close();
  } finally {
    const remaining = (closingCounts.get(sessionId) ?? 1) - 1;
    if (remaining <= 0) closingCounts.delete(sessionId);
    else closingCounts.set(sessionId, remaining);
  }
}

export async function shutdown(): Promise<void> {
  await Promise.allSettled([...pendingCreation.values()]);
  await Promise.allSettled([...sessions.values()].map((s) => s.close()));
  sessions.clear();
  const browser = sharedBrowser;
  sharedBrowser = undefined; // cleared first: this disconnect is deliberate, not worth a warning
  await browser?.close().catch(() => {});
}
