// Structured logger. One pino instance, plus an AsyncLocalStorage holding
// the per-request bindings (reqId, sessionId) so code deep in a tool call
// gets contextual logs without every function growing a `logger` argument;
// callers add their own fields (such as toolName) through boundLogger().
// pino's path-based redact covers structured fields here; credentials inside
// URLs and free text are handled by src/redact.ts.

import pino, { Logger } from "pino";
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "./config";

// Logs go to stderr (fd 2): the stdio transport owns stdout for JSON-RPC
// framing, and any log line to fd 1 would corrupt the wire protocol.
// Synchronous in BOTH modes: in HTTP mode pino's async pipe can drop
// buffered lines on the uncaughtException/shutdown process.exit paths —
// potentially the fatal line itself.
const destination = pino.destination({ dest: 2, sync: true });

// Structured-field redaction. Object paths only — anything that reaches a log
// call as a top-level `{authorization: "..."}` or nested under known bag keys
// (`headers`, `requestHeaders`, `responseHeaders`, `cookies`) gets censored.
// Pino path matching is case-sensitive, so each sensitive key is registered
// in its common casings (lower-case as captured headers arrive, Title-Case
// and UPPER as a hand-written log object might spell it), at the top level
// (a bare path — `*.authorization` alone never matches a top-level key) and
// under the known header bags. Exported for tests.
const SENSITIVE_KEYS = ["authorization", "cookie", "set-cookie", "x-api-key", "proxy-authorization"] as const;

function keyCasings(key: string): string[] {
  const title = key
    .split("-")
    .map((part) => (part === "api" ? "API" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("-");
  return [...new Set([key, title, key.toUpperCase()])];
}

export const REDACT_PATHS: string[] = (() => {
  const paths: string[] = [];
  for (const key of SENSITIVE_KEYS) {
    for (const casing of keyCasings(key)) {
      paths.push(casing, `*.${casing}`, `headers.${casing}`, `requestHeaders.${casing}`, `responseHeaders.${casing}`);
    }
  }
  return paths;
})();

export const logger: Logger = pino(
  {
    level: config.logLevel,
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
