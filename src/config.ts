// All env parsing lives here: parsed and validated once at import time,
// exported as a single frozen object. Fail fast (and loud) on bad values —
// this process should never boot half-configured.

import { redactUrl } from "./redact";

const PLACEHOLDER_API_KEY = "change-me-to-a-long-random-string";
const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;

function fail(message: string): never {
  // The logger depends on this module, so it can't be used here.
  console.error(`[mcp-browser] fatal config error: ${message}`);
  process.exit(1);
}

/** Pure parser, exported for tests: an integer >= `min`, or undefined. */
export function parseInteger(raw: string, min = 0): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= min ? n : undefined;
}

// Every variable this module reads, so the CLI can reject a config file key
// that would otherwise be silently ignored (a typo'd URL_ALLOWLIST must not
// quietly leave the allowlist empty).
const known = new Set<string>(["API_KEY", "CDP_URL"]);

function read(name: string): string | undefined {
  known.add(name);
  const raw = process.env[name];
  return raw === undefined || raw === "" ? undefined : raw;
}

function int(name: string, def: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = read(name);
  if (raw === undefined) return def;
  const n = parseInteger(raw, min);
  if (n === undefined || n > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    fail(`${name} must be an integer ${range}, got "${raw}"`);
  }
  return n;
}

/** Pure predicate, exported for tests: normalizes and parses a boolean-ish
 * env value. Returns undefined for anything that isn't a recognized
 * true/false spelling, so the caller can fail fast instead of silently
 * guessing. */
export function parseBool(raw: string): boolean | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return undefined;
}

function bool(name: string, def: boolean): boolean {
  const raw = read(name);
  if (raw === undefined) return def;
  const parsed = parseBool(raw);
  if (parsed === undefined) {
    fail(`${name} must be a boolean (true/false/1/0/yes/no/on/off), got "${raw}"`);
  }
  return parsed;
}

function csv(name: string): string[] {
  const raw = read(name);
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function oneOf<T extends string>(name: string, allowed: readonly T[], def: T): T {
  const raw = read(name);
  if (raw === undefined) return def;
  const v = raw.trim().toLowerCase() as T;
  if (!allowed.includes(v)) fail(`${name} must be one of ${allowed.join(" | ")}, got "${raw}"`);
  return v;
}

function loadCdpUrl(): string {
  const raw = process.env.CDP_URL || "http://127.0.0.1:9222";
  let protocol: string;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    fail(`CDP_URL is not a valid URL: "${redactUrl(raw)}"`);
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(protocol)) {
    fail(`CDP_URL must use http(s):// or ws(s)://, got "${redactUrl(raw)}"`);
  }
  return raw;
}

/** Pure parser, exported for tests: the canonical API key for a raw env
 * value — trimmed (HTTP header parsing strips surrounding whitespace from
 * `x-api-key`, so a padded configured key could never match), at least 32
 * chars, not the placeholder — or undefined when the value is unusable. */
export function parseApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const key = raw.trim();
  return key.length >= 32 && key !== PLACEHOLDER_API_KEY ? key : undefined;
}

function loadApiKey(): string {
  const key = parseApiKey(process.env.API_KEY);
  if (key === undefined) {
    fail(
      "API_KEY must be set to a random string of at least 32 characters " +
        "(and not the placeholder value). Refusing to start with a weak or " +
        "missing key — see .env.example."
    );
  }
  return key;
}

/** Pure parser, exported for tests: normalize a URL_ALLOWLIST value
 * (lower-cased, surrounding dots and IPv6 brackets stripped). Returns
 * undefined when a non-empty entry normalizes to empty ("." , "[]") — such
 * an entry would silently match no host and deny everything, so config
 * load fails instead. Entries containing whitespace or `/` (a scheme or
 * path pasted in by mistake) are likewise invalid: no hostname can ever
 * equal them. Empty entries (a stray comma) are ignored, as with
 * every csv() list. */
export function parseUrlAllowlist(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim().toLowerCase();
    if (entry === "") continue;
    // A scheme, path or whitespace can never equal a hostname suffix:
    // accepting it would silently deny every navigation (`https://
    // example.com` as an entry matches nothing) — the same trap the
    // empty-normalized-entry rejection exists to prevent.
    if (/\s/.test(entry) || entry.includes("/")) return undefined;
    const unbracketed = entry.startsWith("[") && entry.endsWith("]") ? entry.slice(1, -1) : entry;
    const normalized = unbracketed.replace(/^\.+|\.+$/g, "");
    if (normalized === "") return undefined;
    entries.push(normalized);
  }
  return entries;
}

function loadUrlAllowlist(): string[] {
  const parsed = parseUrlAllowlist(read("URL_ALLOWLIST"));
  if (parsed === undefined) {
    fail(
      'URL_ALLOWLIST has an invalid entry (empty after normalization, or containing whitespace/a path/a scheme) — entries are bare host suffixes like "example.com"'
    );
  }
  return parsed;
}

/** Normalize ALLOWED_HOSTS entries for the transport's exact Host-header
 * match (lower-case hostnames as sent): lower-cased, ALL surrounding dots
 * stripped. Returns undefined when a non-empty entry normalizes to empty
 * (".", "..") — like parseUrlAllowlist, such an entry would silently match
 * nothing (or, filtered out, disable the check entirely), so config load
 * fails instead. Empty entries (a stray comma) are ignored. */
export function normalizeAllowedHosts(entries: readonly string[]): string[] | undefined {
  const out: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim().toLowerCase();
    if (trimmed === "") continue;
    const normalized = trimmed.replace(/^\.+|\.+$/g, "");
    if (normalized === "") return undefined;
    out.push(normalized);
  }
  return out;
}

function loadAllowedHosts(): string[] {
  const parsed = normalizeAllowedHosts(csv("ALLOWED_HOSTS"));
  if (parsed === undefined) {
    fail('ALLOWED_HOSTS has an entry that normalizes to empty (e.g. ".") — remove it');
  }
  return parsed;
}

/** Normalize ALLOWED_ORIGINS entries (scheme/host lower-cased, trailing
 * slash and default port gone via URL.origin) so an origin configured as
 * "https://Example.COM/" matches the Origin header as sent. */
export function normalizeAllowedOrigins(entries: readonly string[]): string[] {
  return entries
    .map((entry) => {
      const trimmed = entry.trim();
      try {
        return new URL(trimmed).origin;
      } catch {
        return trimmed.replace(/\/+$/, "").toLowerCase();
      }
    })
    .filter((entry) => entry !== "" && entry !== "null");
}

// The stdio transport is a private pipe to the process that spawned us:
// there is no HTTP listener, so no API key is needed (or checked).
const transport = oneOf("MCP_TRANSPORT", ["http", "stdio"] as const, "http");

export const config = Object.freeze({
  transport,
  port: int("PORT", 3000, 1, 65535),
  // Empty in stdio mode; the HTTP auth middleware rejects everything when
  // it is empty, so an accidentally-started listener can never be open.
  apiKey: transport === "stdio" ? "" : loadApiKey(),
  logLevel: oneOf("LOG_LEVEL", LOG_LEVELS, "info"),

  // CDP endpoint of the browser backend. An http(s):// URL is resolved via
  // the backend's /json/version discovery endpoint (what stock Chrome
  // needs); a ws(s):// URL is used as the browser WebSocket directly.
  cdpUrl: loadCdpUrl(),

  // SSRF guard (see browser.ts checkUrlAllowed).
  allowPrivateIps: bool("ALLOW_PRIVATE_IPS", false),
  // Lower-cased: hostnames in parsed URLs always are.
  urlAllowlist: loadUrlAllowlist(),
  // Pages can open WebSockets, which request interception never sees. When
  // on, page WebSockets are routed through the same guard. The interception
  // replaces the page's native WebSocket class, which a fingerprinting
  // script can detect — turn off only if that matters more than the guard.
  ssrfGuardWebSockets: bool("SSRF_GUARD_WEBSOCKETS", true),
  // Requests made by service workers bypass request interception, so while
  // the SSRF guard is active they are blocked from registering unless this
  // is turned off. Has no effect when the guard itself is off.
  blockServiceWorkers: bool("BLOCK_SERVICE_WORKERS", true),

  // Per-tab buffers.
  maxTrafficEntries: int("MAX_TRAFFIC_ENTRIES", 1000, 1),
  maxPostBodyBytes: int("MAX_POST_BODY_BYTES", 4096),
  maxConsoleEvents: int("MAX_CONSOLE_EVENTS", 500, 1),
  // Cap on any text payload returned to the model (HTML, text, markdown,
  // snapshot, traffic log, evaluate result).
  maxResponseBytes: int("MAX_RESPONSE_BYTES", 1048576, 1024),
  // Above this, a response body read to measure its size (only attempted
  // when content-length is absent — see browser.ts measureResponseSize) is
  // discarded rather than reported.
  maxBodyMeasureBytes: int("MAX_BODY_MEASURE_BYTES", 262144),

  // Cap on any binary payload returned to the model (download_file,
  // screenshot, pdf) and on the total size of one upload call.
  maxDownloadBytes: int("MAX_DOWNLOAD_BYTES", 10485760, 1),
  maxUploadTotalBytes: int("MAX_UPLOAD_TOTAL_BYTES", 10485760, 1),
  // Downloaded files kept on disk per session; the oldest is deleted first.
  maxDownloads: int("MAX_DOWNLOADS", 20, 1),
  // Open tabs per session, including popups the page opens itself.
  maxTabs: int("MAX_TABS", 20, 1),

  // Timeouts. A zero timeout means "wait forever" to Playwright, so these
  // must be positive.
  evalTimeoutMs: int("EVAL_TIMEOUT_MS", 5000, 1),
  navTimeoutMs: int("NAV_TIMEOUT_MS", 30000, 1),
  cdpConnectTimeoutMs: int("CDP_CONNECT_TIMEOUT_MS", 15000, 1),

  // HTTP layer.
  rateLimitMax: int("RATE_LIMIT_MAX", 600, 1),
  rateLimitWindowMs: int("RATE_LIMIT_WINDOW_MS", 60000, 1),
  // LRU cap on distinct client-IP buckets: bounds memory under a flood of
  // distinct source addresses even before the periodic sweep runs.
  rateLimitMaxIps: int("RATE_LIMIT_MAX_IPS", 10000, 1),
  trustProxy: bool("TRUST_PROXY", false),
  allowedHosts: loadAllowedHosts(),
  allowedOrigins: normalizeAllowedOrigins(csv("ALLOWED_ORIGINS")),
  sessionTtlMs: int("SESSION_TTL_MS", 1800000, 1000),
  maxSessions: int("MAX_SESSIONS", 50, 1),
  // Capped: the value feeds setTimeout, and anything over 2^31-1ms
  // overflows Node's timer and fires immediately instead of bounding the
  // graceful-shutdown wait.
  shutdownTimeoutMs: int("SHUTDOWN_TIMEOUT_MS", 10000, 1, 600000),

  // Tools that hand page content more power: off unless explicitly opted in.
  allowEvaluate: bool("ALLOW_EVALUATE", false),
  allowCookies: bool("ALLOW_COOKIES", false),

  // Persisted profiles (save_profile/load_profile/...): server-side named
  // storage states kept as credential files under this directory. Unset =
  // the tools are not registered at all; they additionally require
  // ALLOW_COOKIES, like every other cookie/state tool.
  profileDir: read("PROFILE_DIR")?.trim() || undefined,
  maxProfiles: int("MAX_PROFILES", 50, 1),
  maxProfileBytes: int("MAX_PROFILE_BYTES", 2097152, 1),

  // Per-session bounded activity log behind get_session_log (in-memory,
  // redacted argument summaries; dropped with the session).
  maxSessionLogEntries: int("MAX_SESSION_LOG_ENTRIES", 500, 1),
});

export type Config = typeof config;

// Not read here, but legitimate in the same environment or config file:
// optional tracing, and the deployment variables docker-compose.yml / the
// Caddyfile use. Enumerated EXACTLY (never by pattern): a typo'd key like
// OBSURA_IMAGE or OTEL_EXPORTER_OTLP_ENDPOIN must be rejected like any
// other unknown key instead of silently never applying.
const EXTERNAL_ENV = new Set([
  "DOMAIN",
  "ACME_EMAIL",
  "MCP_A_PORT",
  "MCP_B_PORT",
  "OBSCURA_IMAGE",
  "OBSCURA_DIGEST",
  "CLOAKBROWSER_IMAGE",
  "CLOAKBROWSER_DIGEST",
  "CADDY_IMAGE",
  "CADDY_DIGEST",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
]);

/** Every variable name this module reads. */
export function configEnvNames(): string[] {
  return [...known].sort();
}

/** Is `name` a variable this server (or its bundled deployment) uses? */
export function isKnownEnvName(name: string): boolean {
  return known.has(name) || EXTERNAL_ENV.has(name);
}
