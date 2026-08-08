// Structured logger. One pino instance, one AsyncLocalStorage for per-request
// bindings (reqId/sessionId/toolName) so tool handlers get contextual logs
// without every function signature growing a `logger` argument. Redaction is
// pino's built-in path-based redact for structured fields; free-text URL
// redaction still lives in browser.ts (URL query params can carry tokens and
// pino's redact can't reach into arbitrary strings).

import pino, { Logger } from "pino";
import { AsyncLocalStorage } from "node:async_hooks";

const LEVEL = process.env.LOG_LEVEL || "info";

// stdio transport owns stdout for JSON-RPC framing — any log line to fd 1
// corrupts the wire protocol and hangs the client. Redirect to fd 2 (stderr)
// when MCP_TRANSPORT=stdio (or when the operator forces it via LOG_DESTINATION).
const STDIO_MODE = process.env.MCP_TRANSPORT === "stdio" || process.env.LOG_DESTINATION === "stderr";
const destination = STDIO_MODE ? pino.destination(2) : undefined;

// Structured-field redaction. Object paths only — anything that reaches a log
// call as a top-level `{authorization: "..."}` or nested under known bag keys
// (`headers`, `requestHeaders`, `responseHeaders`, `cookies`) gets censored.
const REDACT_PATHS = [
  "*.authorization",
  "*.cookie",
  "*.set-cookie",
  "*.x-api-key",
  "*.proxy-authorization",
  "headers.authorization",
  "headers.cookie",
  "headers.set-cookie",
  "headers.x-api-key",
  "headers.proxy-authorization",
  "requestHeaders.authorization",
  "requestHeaders.cookie",
  "requestHeaders.x-api-key",
  "responseHeaders.set-cookie",
];

export const logger: Logger = pino(
  {
    level: LEVEL,
    base: { name: "mcp-browser" },
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  destination
);

// Per-request bindings. `.run(store, fn)` in the /mcp middleware; handlers
// deep in the tool graph read via `getStore()` and mint a child logger with
// those bindings. Undefined outside a request scope (e.g. reaper, boot).
interface RequestStore {
  reqId: string;
  sessionId?: string;
}

export const requestContext = new AsyncLocalStorage<RequestStore>();

export function boundLogger(extra: Record<string, unknown> = {}): Logger {
  const store = requestContext.getStore();
  return store ? logger.child({ ...store, ...extra }) : logger.child(extra);
}
