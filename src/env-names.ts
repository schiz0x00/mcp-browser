// The setting names. Kept free of side effects (no ./config import, no
// process.env) so the CLI can check a name while reporting a broken config
// file.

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

const ALL_NAMES: readonly string[] = [...ENV_NAMES, ...EXTERNAL_ENV];

/** Is `name` a variable this server (or its bundled deployment) uses? */
export function isKnownEnvName(name: string): boolean {
  return ALL_NAMES.includes(name);
}
