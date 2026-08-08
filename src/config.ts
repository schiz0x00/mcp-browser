// All env parsing lives here: parsed and validated once at import time,
// exported as a single frozen object. Fail fast (and loud) on bad values —
// this process should never boot half-configured.

const PLACEHOLDER_API_KEY = "change-me-to-a-long-random-string";

function fail(message: string): never {
  // eslint-disable-next-line no-console
  console.error(`[mcp-browser] fatal config error: ${message}`);
  process.exit(1);
}

function int(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    fail(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return n;
}

/** Pure predicate, exported for tests: normalizes and parses a boolean-ish
 * env value. Returns undefined for anything that isn't a recognized
 * true/false spelling, so the caller can fail fast instead of silently
 * guessing (e.g. "TRUE " with a trailing space, or "1"/"yes"/"on"). */
export function parseBool(raw: string): boolean | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return undefined;
}

function bool(name: string, def: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const parsed = parseBool(raw);
  if (parsed === undefined) {
    fail(`${name} must be a boolean (true/false/1/0/yes/no/on/off), got "${raw}"`);
  }
  return parsed;
}

function csv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadApiKey(): string {
  const key = process.env.API_KEY;
  if (!key || key.length < 32 || key === PLACEHOLDER_API_KEY) {
    fail(
      "API_KEY must be set to a random string of at least 32 characters " +
        "(and not the placeholder value). Refusing to start with a weak or " +
        "missing key — see .env.example."
    );
  }
  return key as string;
}

export const config = Object.freeze({
  port: int("PORT", 3000),
  apiKey: loadApiKey(),

  // Backend-agnostic CDP endpoint (renamed from OBSCURA_CDP_URL: this server
  // drives both the generic-headless and stealth backends over the same
  // Chrome DevTools Protocol connection).
  cdpUrl: process.env.CDP_URL || "ws://127.0.0.1:9222",

  // SSRF guard (browser.ts assertUrlAllowed).
  allowPrivateIps: bool("ALLOW_PRIVATE_IPS", false),
  urlAllowlist: csv("URL_ALLOWLIST"),
  // Opt-in, off by default: pin the DNS-resolved IP into the request instead
  // of letting Chrome re-resolve at connect time, closing the residual
  // DNS-rebind window documented on assertUrlAllowed. NOT YET WIRED — this
  // flag exists but navigate()/analyzeTraffic() don't act on it yet (see
  // TODO comments there). Wiring it correctly needs a per-request Host-header
  // rewrite (SNI breaks otherwise on virtual-hosted HTTPS origins); tracked,
  // not done in P0. See plan file for reasoning.
  ssrfPinIp: bool("SSRF_PIN_IP", false),

  // Traffic log bounds.
  maxTrafficEntries: int("MAX_TRAFFIC_ENTRIES", 1000),
  maxPostBodyBytes: int("MAX_POST_BODY_BYTES", 4096),
  maxResponseBytes: int("MAX_RESPONSE_BYTES", 1048576),
  // Ring-buffer cap for console/pageerror events (browser.ts consoleLog),
  // same pushBounded mechanism as the traffic log above.
  maxConsoleEvents: int("MAX_CONSOLE_EVENTS", 500),
  // Above this, a response body read to measure size (only attempted when
  // content-length is absent — see browser.ts measureResponseSize) is
  // discarded rather than reported, so traffic logging never holds a large
  // body just to report its length.
  maxBodyMeasureBytes: int("MAX_BODY_MEASURE_BYTES", 262144),

  // download_file/upload bounds (P4). See browser.ts downloadFile/upload.
  maxDownloadBytes: int("MAX_DOWNLOAD_BYTES", 10485760),
  maxUploadTotalBytes: int("MAX_UPLOAD_TOTAL_BYTES", 10485760),

  // Timeouts.
  evalTimeoutMs: int("EVAL_TIMEOUT_MS", 5000),
  navTimeoutMs: int("NAV_TIMEOUT_MS", 30000),

  // HTTP layer.
  rateLimitMax: int("RATE_LIMIT_MAX", 600),
  rateLimitWindowMs: int("RATE_LIMIT_WINDOW_MS", 60000),
  // LRU cap on distinct client-IP buckets (server.ts rateLimited). Oldest
  // bucket is evicted once this many exist, independent of the reaper's
  // time-based sweep — bounds memory under an IP-spoofed flood even before
  // the 60s reaper runs.
  rateLimitMaxIps: int("RATE_LIMIT_MAX_IPS", 10000),
  trustProxy: bool("TRUST_PROXY", false),
  allowedHosts: csv("ALLOWED_HOSTS"),
  allowedOrigins: csv("ALLOWED_ORIGINS"),
  sessionTtlMs: int("SESSION_TTL_MS", 1800000),
  maxSessions: int("MAX_SESSIONS", 50),
  shutdownTimeoutMs: int("SHUTDOWN_TIMEOUT_MS", 10000),

  // Lethal-trifecta tools: off unless explicitly opted in.
  allowEvaluate: bool("ALLOW_EVALUATE", false),
  allowCookies: bool("ALLOW_COOKIES", false),
});

export type Config = typeof config;
