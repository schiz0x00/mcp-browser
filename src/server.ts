// Transports: the Express app serving MCP over Streamable HTTP (auth, rate
// limiting, session lifecycle, health and metrics endpoints) and the stdio
// entrypoint. The tool surface itself lives in tools.ts.

import express, { Request, Response, NextFunction } from "express";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { config } from "./config";
import { closeSession, connectBrowser, shutdown, isBrowserConnected } from "./browser";
import { redact, redactUrl } from "./redact";
import { buildServer } from "./tools";
import { logger, requestContext } from "./logger";
import * as metrics from "./metrics";
import { maybeInitOtel, shutdownOtel } from "./otel";

// ---------------------------------------------------------------------------
// Rate limiting and auth
// ---------------------------------------------------------------------------

// Sliding-window rate limiter keyed by client IP, LRU-capped at
// config.rateLimitMaxIps via Map's insertion-order semantics (the oldest
// key is always first). The reaper in boot() sweeps time-expired buckets;
// the cap is a hard backstop that bounds memory even under a flood of
// distinct addresses that outpaces the sweep.
const rateBuckets = new Map<string, number[]>();

/** Records `cost` hits for `ip` (default 1; a JSON-RPC batch body costs
 * its message count — see the /mcp POST handler); true when the window
 * would exceed the limit, in which case NOTHING is recorded. Exported
 * for tests. */
export function rateLimited(ip: string, cost = 1): boolean {
  const now = Date.now();
  const windowStart = now - config.rateLimitWindowMs;
  let hits = rateBuckets.get(ip);
  if (hits) {
    rateBuckets.delete(ip); // re-inserted below: moves to most-recently-used
  } else {
    hits = [];
    if (rateBuckets.size >= config.rateLimitMaxIps) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest !== undefined) rateBuckets.delete(oldest);
    }
  }
  rateBuckets.set(ip, hits);
  while (hits.length > 0 && (hits[0] as number) < windowStart) hits.shift();
  if (hits.length + cost > config.rateLimitMax) return true;
  for (let i = 0; i < cost; i++) hits.push(now);
  return false;
}

/** Exported for tests. */
export function rateBucketCount(): number {
  return rateBuckets.size;
}

function safeEqual(provided: string, expected: string): boolean {
  // Hash both sides to a fixed length first so timingSafeEqual never throws
  // on a length mismatch (which would itself leak the expected key's length).
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// JSON-RPC error codes, matching what the MCP SDK itself sends.
const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_SERVER_ERROR = -32000;
const RPC_SESSION_NOT_FOUND = -32001;

function jsonRpcError(res: Response, status: number, code: number, message: string, id: unknown = null): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id });
}

function header(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

// ---------------------------------------------------------------------------
// HTTP app
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
// With TRUST_PROXY on, req.ip is the left-most X-Forwarded-For entry — only
// sound behind a proxy that overwrites the header (the bundled Caddyfile
// does). Off, it is the socket's peer address.
app.set("trust proxy", config.trustProxy);

// Unauthenticated operational endpoints. Keep them off the public internet
// where you can; the bundled Caddyfile does not route /metrics.
const OPEN_PATHS = new Set(["/health", "/live", "/ready", "/metrics"]);
const REQUEST_ID = /^[\w.-]{1,64}$/;

/** The unauthenticated bypass applies only to the read-only probe methods
 * (GET/HEAD — the operational routes are GET-only), and the path is
 * normalized the way Express routing is (case-insensitive, non-strict
 * trailing slash): a POST to a probe path must authenticate like anything
 * else (and so cannot skip auth + rate limiting to make express.json parse
 * unbounded bodies), while GET /LIVE or /live/ reaches its handler. */
function isOpenProbePath(req: Request): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return OPEN_PATHS.has(req.path.toLowerCase().replace(/\/+$/, ""));
}

// Rate limit + auth run before body parsing, so an unauthenticated caller
// can't spend a JSON-parse pass on every attempt. A request id is bound per
// authenticated call so every log line downstream can be tied to it.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (isOpenProbePath(req)) return next();
  if (rateLimited(req.ip ?? "unknown")) {
    metrics.rateLimitHits.inc();
    res.setHeader("retry-after", Math.ceil(config.rateLimitWindowMs / 1000));
    return res.status(429).json({ error: "rate limit exceeded" });
  }
  const provided = header(req, "x-api-key");
  if (!config.apiKey || provided === undefined || !safeEqual(provided, config.apiKey)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  const supplied = header(req, "x-request-id");
  const reqId = supplied && REQUEST_ID.test(supplied) ? supplied : randomUUID();
  res.setHeader("x-request-id", reqId);
  requestContext.run({ reqId, sessionId: header(req, "mcp-session-id") }, () => next());
});

// Concurrent /mcp POST bound, applied BEFORE the JSON parser: each
// in-flight POST buffers a body of up to ~MAX_UPLOAD_TOTAL_BYTES×4/3
// bytes and retains the parsed arguments while its tool runs, so an
// unbounded number of concurrent large requests could OOM the process
// before any tool-level cap gates the total. Long-lived GET SSE streams
// are not POSTs and are not counted here (per-session inFlight tracking
// covers their reaper protection separately).
const MAX_CONCURRENT_MCP_POSTS = 16;
const MAX_CONCURRENT_MCP_POSTS_PER_IP = 8;
let mcpPostsInFlight = 0;
const mcpPostsInFlightByIp = new Map<string, number>();

/** In-flight /mcp POSTs currently counted against the bound. Exported for
 * tests, which hold slow-body requests open against the cap. */
export function concurrentMcpPostsInFlight(): number {
  return mcpPostsInFlight;
}
/** POST /mcp normalized the way Express routing matches it (case-
 * insensitive, non-strict trailing slash): `/mcp`, `/mcp/` and `/MCP`
 * all reach the handler, so every gate keyed on "the MCP POST" must key
 * on this spelling too. */
function isMcpPost(req: Request): boolean {
  return req.method === "POST" && req.path.toLowerCase().replace(/\/+$/, "") === "/mcp";
}

app.use((req: Request, res: Response, next: NextFunction) => {
  if (!isMcpPost(req)) return next();
  const ip = req.ip ?? "unknown";
  const perIp = mcpPostsInFlightByIp.get(ip) ?? 0;
  if (mcpPostsInFlight >= MAX_CONCURRENT_MCP_POSTS || perIp >= MAX_CONCURRENT_MCP_POSTS_PER_IP) {
    metrics.rateLimitHits.inc();
    res.setHeader("retry-after", "1");
    return res.status(429).json({ error: "too many concurrent requests" });
  }
  mcpPostsInFlight++;
  mcpPostsInFlightByIp.set(ip, perIp + 1);
  res.once("close", () => {
    mcpPostsInFlight--;
    const remaining = (mcpPostsInFlightByIp.get(ip) ?? 1) - 1;
    if (remaining <= 0) mcpPostsInFlightByIp.delete(ip);
    else mcpPostsInFlightByIp.set(ip, remaining);
  });
  return next();
});

// Sized so an `upload` call at MAX_UPLOAD_TOTAL_BYTES (base64 inflates by
// 4/3) still fits, with headroom for the JSON-RPC envelope. Scoped to
// POST /mcp — the only route that consumes a parsed body — so the
// concurrent bound above covers EVERY request that reaches the parser:
// a slow-dripped multi-MB JSON body to any other method/path is never
// buffered at all, instead of ~40 of them OOMing the process stage by
// stage before routing.
const jsonParser = express.json({ limit: Math.ceil((config.maxUploadTotalBytes * 4) / 3) + 1024 * 1024 });
app.use((req: Request, res: Response, next: NextFunction) => {
  if (!isMcpPost(req)) return next();
  return jsonParser(req, res, next);
});

// One Streamable HTTP transport per MCP session, bounded by MAX_SESSIONS
// and reaped after SESSION_TTL_MS without a request.
interface SessionRecord {
  transport: StreamableHTTPServerTransport;
  lastActivity: number;
  /** Requests currently being served, including an open SSE stream. A
   * session is never reaped as idle while this is non-zero: a slow tool
   * call must not have its browser context closed underneath it. */
  inFlight: number;
}
const transports = new Map<string, SessionRecord>();
/** Every transport created, including ones still initializing (not yet in
 * `transports`): shutdown must be able to close those too, or a slow
 * initialize/upload hangs the stopper until the force-exit timer. */
const pendingTransports = new Set<StreamableHTTPServerTransport>();
/** Session teardowns started from transport.onclose but not yet finished
 * (closeSession deletes the session from its map before its async close
 * completes, so browser shutdown's snapshot can miss it): the stopper
 * awaits these before exiting, or temp dirs are orphaned. */
const pendingSessionCloses = new Set<Promise<void>>();
// Initialize requests accepted but not yet registered in `transports`, so a
// burst of concurrent ones can't all slip under MAX_SESSIONS.
let initializing = 0;

// /live: the process is up. /ready (and its alias /health): the browser
// backend is connected, so tool calls can be served.
app.get("/live", (_req, res) => {
  res.status(200).json({ ok: true });
});

// A dropped backend is normally reconnected by the next tool call — but a
// load balancer that stops routing to an unready instance would never send
// one. So an unready probe also kicks off a (rate-limited) reconnect.
const RECONNECT_MIN_INTERVAL_MS = 5000;
let lastReconnectAttempt = 0;

function readiness(_req: Request, res: Response): void {
  const connected = isBrowserConnected();
  if (!connected && Date.now() - lastReconnectAttempt >= RECONNECT_MIN_INTERVAL_MS) {
    lastReconnectAttempt = Date.now();
    connectBrowser().then(
      () => logger.info("reconnected to CDP backend"),
      (err) => logger.warn({ err: redact(err) }, "CDP backend still unreachable")
    );
  }
  res.status(connected ? 200 : 503).json({ ok: connected, sessions: transports.size });
}
app.get("/ready", readiness);
app.get("/health", readiness);

app.get("/metrics", (_req, res) => {
  metrics.sessionsActive.set(transports.size);
  res.setHeader("content-type", "text/plain; version=0.0.4; charset=utf-8");
  res.status(200).send(metrics.render());
});

/** Count a request against its session until the response is finished or
 * the client goes away, and mark the session active at both ends. A POST
 * whose client vanishes mid-request (response never finished) also closes
 * the transport: the SDK handler otherwise keeps running detached with
 * nobody listening — executing remaining tool work with its in-flight
 * protection already released. Closing the transport aborts its calls
 * and tears the session down through the normal path. */
function trackRequest(record: SessionRecord, req: Request, res: Response): void {
  record.lastActivity = Date.now();
  record.inFlight++;
  res.once("close", () => {
    record.inFlight--;
    record.lastActivity = Date.now();
    if (req.method === "POST" && !res.writableEnded) {
      record.transport
        .close()
        .catch((err) => logger.error({ err: redact(err) }, "transport close on client disconnect failed"));
    }
  });
}

function newTransport(): StreamableHTTPServerTransport {
  const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableDnsRebindingProtection: true,
    allowedHosts: config.allowedHosts.length > 0 ? config.allowedHosts : undefined,
    allowedOrigins: config.allowedOrigins.length > 0 ? config.allowedOrigins : undefined,
    onsessioninitialized: async (id: string) => {
      transports.set(id, { transport, lastActivity: Date.now(), inFlight: 0 });
      // Built here (not earlier) so every tool handler closes over the
      // now-known session id; this runs before the transport dispatches
      // the initialize message to the server.
      try {
        await buildServer(id).connect(transport);
      } catch (err) {
        transports.delete(id); // don't let a half-made session hold a slot
        throw err;
      }
    },
  });
  pendingTransports.add(transport);
  transport.onclose = () => {
    pendingTransports.delete(transport);
    const id = transport.sessionId;
    if (!id) return;
    transports.delete(id);
    const closing = closeSession(id).catch((err) =>
      logger.error({ sessionId: id, err: redact(err) }, "closeSession failed")
    );
    pendingSessionCloses.add(closing);
    void closing.finally(() => {
      pendingSessionCloses.delete(closing);
    });
  };
  return transport;
}

app.post("/mcp", async (req: Request, res: Response) => {
  try {
    // JSON-RPC batching: the transport accepts an array body and
    // dispatches EVERY message, but the pre-parse rate limiter charged
    // this HTTP request once — a 100-message batch would do 100× the
    // budgeted tool-call work per charged hit. Charge the remaining
    // messages now (the first was charged by the middleware) before
    // anything is dispatched.
    if (Array.isArray(req.body) && req.body.length > 1) {
      if (rateLimited(req.ip ?? "unknown", req.body.length - 1)) {
        metrics.rateLimitHits.inc();
        res.setHeader("retry-after", Math.ceil(config.rateLimitWindowMs / 1000));
        jsonRpcError(res, 429, RPC_SERVER_ERROR, "rate limit exceeded");
        return;
      }
    }
    const sessionId = header(req, "mcp-session-id");
    let transport: StreamableHTTPServerTransport;

    if (sessionId !== undefined) {
      const existing = transports.get(sessionId);
      if (!existing) {
        // 404 is what tells a spec-following client its session is gone
        // (reaped, or the server restarted) and to initialize a new one.
        jsonRpcError(res, 404, RPC_SESSION_NOT_FOUND, "Session not found");
        return;
      }
      trackRequest(existing, req, res);
      transport = existing.transport;
    } else if (
      isInitializeRequest(
        // A one-element batch is still an initialize request to the SDK
        // transport (and batches are handled elsewhere): unwrap it for
        // the routing check and the capacity-error id.
        Array.isArray(req.body) && req.body.length === 1 ? req.body[0] : req.body
      )
    ) {
      if (transports.size + initializing >= config.maxSessions) {
        const body = Array.isArray(req.body) && req.body.length === 1 ? req.body[0] : req.body;
        const id = (body as { id?: unknown }).id ?? null;
        jsonRpcError(res, 503, RPC_SERVER_ERROR, "Server at capacity: too many active sessions", id);
        return;
      }
      const transport = newTransport();
      initializing++;
      try {
        await transport.handleRequest(req, res, req.body);
      } finally {
        initializing--;
        // A failed initialize (SDK error response, or connect() throwing
        // inside onsessioninitialized) is never closed by the SDK and
        // never lands in `transports` — close it here so its onclose
        // reclaims the pendingTransports slot instead of leaking one
        // transport object per rejected attempt.
        const sessionId = transport.sessionId;
        if (sessionId === undefined || !transports.has(sessionId)) {
          await transport.close().catch(() => {});
        }
      }
      return;
    } else {
      jsonRpcError(
        res,
        400,
        RPC_INVALID_REQUEST,
        "Bad request: no mcp-session-id header and not an initialize request"
      );
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error({ err: redact(err) }, "/mcp POST error");
    if (!res.headersSent) jsonRpcError(res, 500, RPC_SERVER_ERROR, "Internal server error");
    else if (!res.writableEnded) res.end(); // never leave a half-written response open
  }
});

// SSE stream (GET) and explicit session teardown (DELETE).
const sessionRoute = async (req: Request, res: Response) => {
  try {
    const sessionId = header(req, "mcp-session-id");
    if (sessionId === undefined) {
      jsonRpcError(res, 400, RPC_INVALID_REQUEST, "Bad request: mcp-session-id header required");
      return;
    }
    const record = transports.get(sessionId);
    if (!record) {
      jsonRpcError(res, 404, RPC_SESSION_NOT_FOUND, "Session not found");
      return;
    }
    trackRequest(record, req, res);
    await record.transport.handleRequest(req, res);
  } catch (err) {
    logger.error({ method: req.method, err: redact(err) }, "/mcp session route error");
    if (!res.headersSent) jsonRpcError(res, 500, RPC_SERVER_ERROR, "Internal server error");
    else if (!res.writableEnded) res.end();
  }
};
app.get("/mcp", sessionRoute);
app.delete("/mcp", sessionRoute);

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "not found" });
});

// Body-parser failures (malformed JSON, oversized body) and anything else
// that escapes a route: a JSON body, never Express's HTML error page.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const status = (err as { status?: number }).status;
  if (res.headersSent) return;
  if (typeof status === "number" && status >= 400 && status < 500) {
    if (status === 413) jsonRpcError(res, 413, RPC_INVALID_REQUEST, "Request body too large");
    else jsonRpcError(res, status, RPC_PARSE_ERROR, "Malformed request body");
    return;
  }
  logger.error({ err: redact(err) }, "unhandled request error");
  jsonRpcError(res, 500, RPC_SERVER_ERROR, "Internal server error");
});

// `app` and `transports` are exported for the test harnesses, which listen
// on an ephemeral port and tear sessions down between runs.
export { app, transports, shutdown };

// ---------------------------------------------------------------------------
// Process entrypoints
// ---------------------------------------------------------------------------

/**
 * Close sessions idle for longer than SESSION_TTL_MS (never one with a
 * request in flight) and drop expired rate-limit buckets. Run periodically
 * by boot(); exported, with `now` injectable, for tests.
 */
export function sweepIdle(now = Date.now()): void {
  for (const [id, record] of transports) {
    if (record.inFlight === 0 && now - record.lastActivity > config.sessionTtlMs) {
      logger.info({ sessionId: id }, "reaping idle session");
      record.transport.close().catch((err) => logger.error({ sessionId: id, err: redact(err) }, "reap close failed"));
    }
  }
  const windowStart = now - config.rateLimitWindowMs;
  for (const [ip, hits] of rateBuckets) {
    while (hits.length > 0 && hits[0] < windowStart) hits.shift();
    if (hits.length === 0) rateBuckets.delete(ip);
  }
}

function installCrashHandlers(): void {
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: redact(reason) }, "unhandledRejection");
  });
  process.on("uncaughtException", (err) => {
    logger.fatal({ err: redact(err) }, "uncaughtException");
    // State after an uncaught exception is not trustworthy — exit and let
    // the supervisor (container restart policy, MCP client) start clean.
    process.exit(1);
  });
}

/** Run `stop` once on SIGINT/SIGTERM, with a hard exit if it stalls. A
 * second signal force-exits immediately (an operator mashing Ctrl+C during
 * a hung shutdown must not wait out the full timeout), and a failed stop
 * exits non-zero rather than reporting success. */
function onShutdownSignal(stop: (reason: string) => Promise<void>): (reason: string) => void {
  let shuttingDown = false;
  let stopFailed = false;
  const run = (reason: string) => {
    if (shuttingDown) {
      // A second OS signal force-exits; duplicate internal triggers
      // (stdin end+close and transport close all fire together) are
      // just ignored — shutdown is already running.
      if (reason === "SIGINT" || reason === "SIGTERM") {
        logger.error({ reason }, "second shutdown signal — forcing exit");
        process.exit(1);
      }
      return;
    }
    shuttingDown = true;
    logger.info({ reason }, "shutting down");
    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs: config.shutdownTimeoutMs }, "graceful shutdown exceeded, forcing exit");
      process.exit(1);
    }, config.shutdownTimeoutMs);
    forceExit.unref();
    stop(reason)
      .catch((err) => {
        stopFailed = true;
        logger.error({ err: redact(err) }, "shutdown failed");
      })
      .finally(() => process.exit(stopFailed ? 1 : 0));
  };
  process.on("SIGINT", () => run("SIGINT"));
  process.on("SIGTERM", () => run("SIGTERM"));
  return run;
}

/** Start the HTTP server on config.port. */
export function boot(): void {
  maybeInitOtel();
  installCrashHandlers();

  // On an unref'd timer so it never keeps the process alive on its own.
  const REAP_INTERVAL_MS = 60000;
  const reaper = setInterval(() => sweepIdle(), REAP_INTERVAL_MS);
  reaper.unref();

  const httpServer = app.listen(config.port, () => {
    logger.info({ port: config.port, path: "/mcp" }, "mcp-browser HTTP listening");
    connectBrowser().then(
      () => logger.info({ cdpUrl: redactUrl(config.cdpUrl) }, "connected to CDP backend"),
      (err) =>
        logger.warn(
          { cdpUrl: redactUrl(config.cdpUrl), err: redact(err) },
          "CDP backend not reachable yet — will retry on the next tool call or readiness probe"
        )
    );
  });

  // Bound connection/header abuse at the socket layer: a finite
  // connection cap, and a headers timeout so a slow-dripping header
  // block cannot pin connections indefinitely. (No requestTimeout:
  // long-running tool responses legitimately hold POST responses open,
  // and that timeout governs request receipt, not processing.)
  httpServer.maxConnections = 256;
  httpServer.headersTimeout = 20000;

  // A port that can't be bound is a configuration problem: say so plainly.
  httpServer.on("error", (err) => {
    logger.fatal({ port: config.port, err: redact(err) }, "HTTP server failed to listen");
    process.exit(1);
  });

  onShutdownSignal(async () => {
    clearInterval(reaper);
    // Stop accepting connections first, then end the sessions (which ends
    // their open SSE streams), then the browser connection. Pending
    // (still-initializing) transports are closed too, and live sockets
    // destroyed outright: closeIdleConnections alone cannot end a slow
    // initialize/upload, and awaiting `closed` would hang until the
    // force-exit timer (skipping the OTel flush).
    const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
    const allTransports = new Set<StreamableHTTPServerTransport>(pendingTransports);
    for (const record of transports.values()) allTransports.add(record.transport);
    await Promise.allSettled([...allTransports].map((transport) => transport.close()));
    httpServer.closeAllConnections();
    // Session teardowns already in flight (their sessions are deleted
    // from the browser map before their async close completes) must
    // finish before the process exits, or their temp dirs are orphaned.
    await Promise.allSettled([...pendingSessionCloses]);
    await shutdown();
    await closed;
    // Flush traces before the stopper's finally exits the process.
    await shutdownOtel();
  });
}

/**
 * Serve MCP over stdin/stdout: no HTTP listener, no auth, one implicit
 * session. The browser connects lazily on the first tool call.
 */
export async function bootStdio(): Promise<void> {
  maybeInitOtel();
  installCrashHandlers();
  const server = buildServer("stdio");
  const transport = new StdioServerTransport();

  const stop = onShutdownSignal(async () => {
    await transport.close().catch(() => {});
    await shutdown();
    await shutdownOtel();
  });
  // The client going away is the normal way a stdio server ends: without
  // this the process (and its browser context) would outlive its client.
  transport.onclose = () => stop("transport closed");
  process.stdin.on("end", () => stop("stdin closed"));
  process.stdin.on("close", () => stop("stdin closed"));

  await server.connect(transport);
  logger.info("mcp-browser stdio transport ready");
}

// `node dist/server.js` still starts the HTTP server; the supported entry
// point (flags, --stdio, --config) is dist/cli.js.
if (require.main === module) {
  boot();
}
