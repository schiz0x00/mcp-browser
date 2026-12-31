// The setting names, and "did you mean" matching for misspelled ones. Kept
// free of side effects (no ./config import, no process.env) so the CLI can
// check a config file's keys before config loading can fail on them, and
// check a name while reporting a broken config file.

/** Every variable config.ts reads; its readers only accept these names. */
export const ENV_NAMES = [
  "MCP_TRANSPORT",
  "PORT",
  "API_KEY",
  "LOG_LEVEL",
  "CDP_URL",
  "ALLOW_PRIVATE_IPS",
  "URL_ALLOWLIST",
  "SSRF_GUARD_WEBSOCKETS",
  "BLOCK_SERVICE_WORKERS",
  "MAX_TRAFFIC_ENTRIES",
  "MAX_POST_BODY_BYTES",
  "MAX_CONSOLE_EVENTS",
  "MAX_RESPONSE_BYTES",
  "MAX_BODY_MEASURE_BYTES",
  "MAX_DOWNLOAD_BYTES",
  "MAX_UPLOAD_TOTAL_BYTES",
  "MAX_DOWNLOADS",
  "MAX_TABS",
  "EVAL_TIMEOUT_MS",
  "NAV_TIMEOUT_MS",
  "CDP_CONNECT_TIMEOUT_MS",
  "RATE_LIMIT_MAX",
  "RATE_LIMIT_WINDOW_MS",
  "RATE_LIMIT_MAX_IPS",
  "TRUST_PROXY",
  "ALLOWED_HOSTS",
  "ALLOWED_ORIGINS",
  "SESSION_TTL_MS",
  "MAX_SESSIONS",
  "SHUTDOWN_TIMEOUT_MS",
  "ALLOW_EVALUATE",
  "ALLOW_COOKIES",
  "PROFILE_DIR",
  "MAX_PROFILES",
  "MAX_PROFILE_BYTES",
  "MAX_SESSION_LOG_ENTRIES",
] as const;

export type EnvName = (typeof ENV_NAMES)[number];

// Not read by config.ts, but legitimate in the same environment or config file:
// optional tracing, and the deployment variables docker-compose.yml / the
// Caddyfile use. Enumerated EXACTLY (never by pattern): a typo'd key like
// OBSURA_IMAGE or OTEL_EXPORTER_OTLP_ENDPOIN must be rejected like any
// other unknown key instead of silently never applying.
const EXTERNAL_ENV = [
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
];

// Order matters: an equally close suggestion goes to the earlier name.
const ALL_NAMES: readonly string[] = [...ENV_NAMES, ...EXTERNAL_ENV];

/** Is `name` a variable this server (or its bundled deployment) uses? */
export function isKnownEnvName(name: string): boolean {
  return ALL_NAMES.includes(name);
}

/** Case and word separators don't count: allowEvaluate is ALLOW_EVALUATE. */
function normalize(name: string): string {
  return name.toUpperCase().replace(/[_\-\s]/g, "");
}

/** Edit distance where insert, delete, substitute and adjacent swap each
 * cost 1 (optimal string alignment). */
function editDistance(a: string, b: string): number {
  const d = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    d.push([i]);
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** The setting a misspelled name was probably meant to be, if any is close.
 * Short names tolerate one edit, longer ones two. */
export function suggestEnvName(name: string): string | undefined {
  const typed = normalize(name);
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of ALL_NAMES) {
    const target = normalize(candidate);
    const distance = editDistance(typed, target);
    if (distance <= (target.length <= 5 ? 1 : 2) && distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
