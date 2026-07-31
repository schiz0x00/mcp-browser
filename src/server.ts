import express, { Request, Response, NextFunction } from "express";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { config } from "./config";
import {
  getSession,
  closeSession,
  connectBrowser,
  shutdown,
  isBrowserConnected,
  summarize,
  type WaitUntil,
  type TrafficEntry,
  type CookieInput,
} from "./browser";

const WAIT_UNTIL = z.enum(["load", "domcontentloaded", "networkidle"]);

// ---------------------------------------------------------------------------
// MCP server per session (architecture: one BrowserContext/Page/traffic per
// MCP session id, resolved fresh by every tool handler via getSession).
// ---------------------------------------------------------------------------

function buildServer(sessionId: string): McpServer {
  const server = new McpServer({
    name: "mcp-browser",
    version: "1.0.0",
  });

  const text = (obj: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
  });

  // Caps a traffic payload to `limit` entries and to MAX_RESPONSE_BYTES once
  // serialized, halving the shown slice until it fits (finding 17). Returns
  // a plain object — the caller still runs it through `text()`.
  function boundedTraffic(entries: TrafficEntry[], limit: number) {
    const summary = summarize(entries);
    let shown = entries.slice(0, Math.max(0, limit));
    const build = () => ({
      summary,
      totalRequests: entries.length,
      shownRequests: shown.length,
      truncated: shown.length < entries.length,
      requests: shown,
    });
    let payload = build();
    while (shown.length > 0 && Buffer.byteLength(JSON.stringify(payload), "utf8") > config.maxResponseBytes) {
      shown = shown.slice(0, Math.floor(shown.length / 2));
      payload = build();
    }
    return payload;
  }

  // Wrapper: casts to `any` at the SDK boundary to avoid a known TS2589
  // deep-inference error in @modelcontextprotocol/sdk's registerTool zod
  // typing. The generic <TArgs> still gives every call site (and therefore
  // every handler body below) full compile-time checking against its own
  // input shape.
  function registerTool<TArgs>(
    name: string,
    toolConfig: unknown,
    handler: (args: TArgs) => unknown | Promise<unknown>
  ): void {
    (server.registerTool as any)(name, toolConfig, handler);
  }

  registerTool<{ url: string; waitUntil?: WaitUntil }>(
    "navigate",
    {
      title: "Navigate",
      description: "Navigate the browser to a URL.",
      inputSchema: {
        url: z.string().url(),
        waitUntil: WAIT_UNTIL.optional().describe("load | domcontentloaded | networkidle"),
      },
    },
    async ({ url, waitUntil }) => {
      const session = await getSession(sessionId);
      return text(await session.navigate(url, waitUntil));
    }
  );

  registerTool<{ url: string; waitUntil?: WaitUntil; settleMs?: number; limit?: number }>(
    "analyze_traffic",
    {
      title: "Analyze traffic",
      description:
        "Navigate to a URL and capture the request/response log (method, URL, status, headers, sizes, timing) plus an aggregated summary.",
      inputSchema: {
        url: z.string().url(),
        waitUntil: WAIT_UNTIL.optional().describe("load | domcontentloaded | networkidle (default networkidle)"),
        settleMs: z.number().int().min(0).max(30000).optional(),
        limit: z.number().int().min(1).max(2000).optional().describe("max requests returned (default 200)"),
      },
    },
    async ({ url, waitUntil, settleMs, limit }) => {
      const session = await getSession(sessionId);
      const result = await session.analyzeTraffic(url, waitUntil, settleMs);
      return text({
        finalUrl: result.finalUrl,
        documentStatus: result.documentStatus,
        ...boundedTraffic(result.requests, limit ?? 200),
      });
    }
  );

  registerTool<{ urlContains?: string; resourceType?: string; limit?: number }>(
    "get_traffic",
    {
      title: "Get traffic",
      description:
        "Return the currently accumulated request/response log (since the last clear/analyze). Optionally filter by substring or resource type.",
      inputSchema: {
        urlContains: z.string().optional(),
        resourceType: z.string().optional(),
        limit: z.number().int().min(1).max(2000).optional().describe("max requests returned (default 200)"),
      },
    },
    async ({ urlContains, resourceType, limit }) => {
      const session = await getSession(sessionId);
      let entries = session.getTraffic();
      if (urlContains) entries = entries.filter((e) => e.url.includes(urlContains));
      if (resourceType) entries = entries.filter((e) => e.resourceType === resourceType);
      return text(boundedTraffic(entries, limit ?? 200));
    }
  );

  registerTool<Record<string, never>>(
    "clear_traffic",
    { title: "Clear traffic", description: "Reset the traffic log.", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      session.clearTraffic();
      return text({ ok: true });
    }
  );

  registerTool<{ selector: string; timeoutMs?: number }>(
    "click",
    {
      title: "Click",
      description: "Wait for a CSS selector to be visible, then click it.",
      inputSchema: {
        selector: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ selector, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.click(selector, timeoutMs ?? 5000));
    }
  );

  registerTool<{ selector: string; timeoutMs?: number }>(
    "wait_for_selector",
    {
      title: "Wait for selector",
      description: "Wait for a CSS selector to appear in the DOM before proceeding.",
      inputSchema: {
        selector: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ selector, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.waitForSelector(selector, timeoutMs ?? 5000));
    }
  );

  registerTool<Record<string, never>>(
    "get_html",
    { title: "Get HTML", description: "Return the current page's HTML (capped, with a truncation marker).", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      return { content: [{ type: "text" as const, text: await session.getHtml() }] };
    }
  );

  // Lethal-trifecta risk: get_html/analyze_traffic pull attacker-controlled
  // page content into the model's context. If `evaluate` is also enabled, a
  // prompt injection hidden in that content could induce the model to run
  // arbitrary JS in the page, and (with cookies also enabled) read session
  // cookies and exfiltrate them via `navigate`. Both gates default to off.
  if (config.allowEvaluate) {
    registerTool<{ script: string }>(
      "evaluate",
      {
        title: "Evaluate JS",
        description: "Run a JavaScript expression in the page and return the result.",
        inputSchema: { script: z.string() },
      },
      async ({ script }) => {
        const session = await getSession(sessionId);
        return text({ result: await session.evaluate(script) });
      }
    );
  }

  registerTool<Record<string, never>>(
    "screenshot",
    { title: "Screenshot", description: "Capture a PNG screenshot of the current page.", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      return { content: [{ type: "image" as const, data: await session.screenshot(), mimeType: "image/png" }] };
    }
  );

  if (config.allowCookies) {
    registerTool<{ cookies: CookieInput[] }>(
      "set_cookies",
      {
        title: "Set Cookies",
        description: "Inject cookies into the browser context (e.g., for session login).",
        inputSchema: {
          cookies: z.array(
            z.object({
              name: z.string(),
              value: z.string(),
              domain: z.string(),
              path: z.string().optional(),
            })
          ),
        },
      },
      async ({ cookies }) => {
        const session = await getSession(sessionId);
        return text(await session.setCookies(cookies));
      }
    );

    registerTool<Record<string, never>>(
      "get_cookies",
      { title: "Get Cookies", description: "Retrieve all cookies from the current context.", inputSchema: {} },
      async () => {
        const session = await getSession(sessionId);
        return text(await session.getCookies());
      }
    );
  }

  return server;
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

const app = express();
app.set("trust proxy", config.trustProxy);

function clientIp(req: Request): string {
  if (config.trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const first = Array.isArray(xff) ? xff[0] : xff?.split(",")[0];
    if (first?.trim()) return first.trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

// Sliding-window rate limiter, keyed by client IP.
// ponytail: unbounded Map keyed by IP is a theoretical memory DoS if exposed
// directly to the open internet; fine for a single-tenant server behind
// Caddy. Swap for an LRU-capped store if that ever changes. Stale buckets
// are swept by the reaper below.
const rateBuckets = new Map<string, number[]>();

// Exported for selftest.ts; not otherwise used outside this module.
export function rateLimited(ip: string): boolean {
  const now = Date.now();
  const windowStart = now - config.rateLimitWindowMs;
  let hits = rateBuckets.get(ip);
  if (!hits) {
    hits = [];
    rateBuckets.set(ip, hits);
  }
  while (hits.length > 0 && hits[0] < windowStart) hits.shift();
  if (hits.length >= config.rateLimitMax) return true;
  hits.push(now);
  return false;
}

function safeEqual(provided: string, expected: string): boolean {
  // Hash both sides to a fixed length first so timingSafeEqual never throws
  // on a length mismatch (which would itself leak the expected key's length).
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Rate-limit + auth run before body parsing, so an unauthenticated caller
// can't spend a JSON-parse pass on every brute-force attempt.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/health") return next();
  if (rateLimited(clientIp(req))) {
    return res.status(429).json({ error: "rate limit exceeded" });
  }
  const provided = req.headers["x-api-key"];
  if (typeof provided !== "string" || !safeEqual(provided, config.apiKey)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
});

app.use(express.json({ limit: "10mb" }));

// Streamable HTTP transport with session management (finding 16: bounded,
// with idle reaping and a hard session cap).
interface SessionRecord {
  transport: StreamableHTTPServerTransport;
  lastActivity: number;
}
const transports = new Map<string, SessionRecord>();

app.get("/health", (_req, res) => {
  const connected = isBrowserConnected();
  res.status(connected ? 200 : 503).json({ ok: connected, sessions: transports.size });
});

function allowedHostsOpt(): string[] | undefined {
  return config.allowedHosts.length > 0 ? config.allowedHosts : undefined;
}
function allowedOriginsOpt(): string[] | undefined {
  return config.allowedOrigins.length > 0 ? config.allowedOrigins : undefined;
}

app.post("/mcp", async (req: Request, res: Response) => {
  try {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const existing = sessionId ? transports.get(sessionId) : undefined;
    let transport: StreamableHTTPServerTransport;

    if (existing) {
      existing.lastActivity = Date.now();
      transport = existing.transport;
    } else if (isInitializeRequest(req.body)) {
      if (transports.size >= config.maxSessions) {
        res.status(503).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Server at capacity: too many active sessions" },
          id: (req.body as { id?: unknown })?.id ?? null,
        });
        return;
      }
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableDnsRebindingProtection: true,
        allowedHosts: allowedHostsOpt(),
        allowedOrigins: allowedOriginsOpt(),
        onsessioninitialized: async (id: string) => {
          transports.set(id, { transport, lastActivity: Date.now() });
          // Built here (not before) so every tool handler closes over the
          // now-known session id — this fires before the transport dispatches
          // the initialize message to the server's onmessage handler.
          await buildServer(id).connect(transport);
        },
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id) {
          transports.delete(id);
          closeSession(id).catch((err) => console.error(`[mcp-browser] closeSession(${id}) failed:`, err));
        }
      };
    } else {
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "No valid session" }, id: null });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[mcp-browser] /mcp POST error:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32000, message: "Internal server error" }, id: null });
    }
  }
});

// SSE stream + session teardown for the Streamable HTTP transport.
const sessionRoute = async (req: Request, res: Response) => {
  try {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const record = sessionId ? transports.get(sessionId) : undefined;
    if (!record) {
      res.status(400).send("No valid session");
      return;
    }
    record.lastActivity = Date.now();
    await record.transport.handleRequest(req, res);
  } catch (err) {
    console.error(`[mcp-browser] /mcp ${req.method} error:`, err);
    if (!res.headersSent) res.status(500).send("Internal server error");
  }
};
app.get("/mcp", sessionRoute);
app.delete("/mcp", sessionRoute);

// Everything below actually boots the process (listens on a port, connects
// to the browser, installs process-wide signal/error handlers). Gated behind
// `require.main` so selftest.ts can import the pure/testable pieces above
// (rateLimited, the app's route wiring) without side effects.
if (require.main === module) {
  // Idle-session reaper + rate-bucket sweep, on an unref'd timer so it never
  // keeps the process alive on its own.
  const REAP_INTERVAL_MS = 60000;
  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [id, record] of transports) {
      if (now - record.lastActivity > config.sessionTtlMs) {
        console.warn(`[mcp-browser] reaping idle session ${id}`);
        record.transport.close().catch((err) => console.error(`[mcp-browser] reap close(${id}) failed:`, err));
      }
    }
    const windowStart = now - config.rateLimitWindowMs;
    for (const [ip, hits] of rateBuckets) {
      while (hits.length > 0 && hits[0] < windowStart) hits.shift();
      if (hits.length === 0) rateBuckets.delete(ip);
    }
  }, REAP_INTERVAL_MS);
  reaper.unref();

  process.on("unhandledRejection", (reason) => {
    console.error("[mcp-browser] unhandledRejection:", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[mcp-browser] uncaughtException:", err);
    // State after an uncaught exception is not trustworthy — exit and let the
    // container's restart policy bring up a clean process.
    process.exit(1);
  });

  const httpServer = app.listen(config.port, async () => {
    console.log(`mcp-browser (MCP/HTTP) listening on :${config.port}/mcp`);
    try {
      await connectBrowser();
      console.log(`connected to CDP backend at ${config.cdpUrl}`);
    } catch {
      console.warn(`CDP backend not reachable at ${config.cdpUrl} yet — will connect on first tool call`);
    }
  });

  let shuttingDown = false;
  const stop = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[mcp-browser] ${signal} received, shutting down...`);

    const forceExit = setTimeout(() => {
      console.error(`[mcp-browser] graceful shutdown exceeded ${config.shutdownTimeoutMs}ms, forcing exit`);
      process.exit(1);
    }, config.shutdownTimeoutMs);

    clearInterval(reaper);
    for (const record of transports.values()) {
      await record.transport.close().catch(() => {});
    }
    await shutdown().catch((err) => console.error("[mcp-browser] browser shutdown() failed:", err));

    httpServer.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}
