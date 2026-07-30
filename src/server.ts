import express, { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  initBrowser,
  navigate,
  click,
  getHtml,
  evaluate,
  screenshot,
  analyzeTraffic,
  getTraffic,
  clearTraffic,
  summarize,
  setCookies,
  getCookies,
  shutdown,
} from "./browser";

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY || ""; // empty = auth disabled (dev)

/** Build a fresh MCP server instance with all browser tools registered. */
function buildServer(): McpServer {
  const server = new McpServer({
    name: "mcp-browser",
    version: "1.0.0",
  });

  const text = (obj: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
  });

  // Wrapper: casts args to `any` to avoid a known TS2589 deep-inference error
  // in @modelcontextprotocol/sdk's registerTool zod typing.
  const registerTool = (
    name: string,
    config: unknown,
    handler: (args: any) => unknown
  ) => (server.registerTool as any)(name, config, handler);

  registerTool(
    "navigate",
    {
      title: "Navigate",
      description: "Navigate the Obscura browser to a URL.",
      inputSchema: {
        url: z.string().url(),
        waitUntil: z
          .string()
          .optional()
          .describe("load | domcontentloaded | networkidle"),
      },
    },
    async ({ url, waitUntil }) => text(await navigate(url, waitUntil as any))
  );

  registerTool(
    "analyze_traffic",
    {
      title: "Analyze traffic",
      description:
        "Navigate to a URL and capture the full request/response log (method, URL, status, headers, sizes, timing) plus an aggregated summary.",
      inputSchema: {
        url: z.string().url(),
        waitUntil: z
          .string()
          .optional()
          .describe("load | domcontentloaded | networkidle (default networkidle)"),
        settleMs: z.number().int().min(0).max(30000).optional(),
      },
    },
    async ({ url, waitUntil, settleMs }) =>
      text(await analyzeTraffic(url, waitUntil as any, settleMs))
  );

  registerTool(
    "get_traffic",
    {
      title: "Get traffic",
      description:
        "Return the currently accumulated request/response log (since the last clear/analyze). Optionally filter by substring or resource type.",
      inputSchema: {
        urlContains: z.string().optional(),
        resourceType: z.string().optional(),
      },
    },
    async ({ urlContains, resourceType }) => {
      let entries = getTraffic();
      if (urlContains) entries = entries.filter((e) => e.url.includes(urlContains));
      if (resourceType) entries = entries.filter((e) => e.resourceType === resourceType);
      return text({ summary: summarize(entries), requests: entries });
    }
  );

  registerTool(
    "clear_traffic",
    { title: "Clear traffic", description: "Reset the traffic log.", inputSchema: {} },
    async () => {
      clearTraffic();
      return text({ ok: true });
    }
  );

  registerTool(
    "click",
    {
      title: "Click",
      description: "Click an element by CSS selector.",
      inputSchema: { selector: z.string() },
    },
    async ({ selector }) => text(await click(selector))
  );

  registerTool(
    "get_html",
    { title: "Get HTML", description: "Return the current page's full HTML.", inputSchema: {} },
    async () => ({ content: [{ type: "text" as const, text: await getHtml() }] })
  );

  registerTool(
    "evaluate",
    {
      title: "Evaluate JS",
      description: "Run a JavaScript expression in the page and return the result.",
      inputSchema: { script: z.string() },
    },
    async ({ script }) => text({ result: await evaluate(script) })
  );

  registerTool(
    "screenshot",
    {
      title: "Screenshot",
      description: "Capture a PNG screenshot of the current page.",
      inputSchema: {},
    },
    async () => ({
      content: [{ type: "image" as const, data: await screenshot(), mimeType: "image/png" }],
    })
  );

  registerTool(
    "set_cookies",
    {
      title: "Set Cookies",
      description: "Inject cookies into the browser (e.g., for session login).",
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
    async ({ cookies }) => text(await setCookies(cookies))
  );

  registerTool(
    "get_cookies",
    {
      title: "Get Cookies",
      description: "Retrieve all cookies from the current context.",
      inputSchema: {},
    },
    async () => text(await getCookies())
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "10mb" }));

// Optional API-key gate (skipped when API_KEY is empty).
app.use((req: Request, res: Response, next) => {
  if (req.path === "/health") return next();
  if (API_KEY && req.headers["x-api-key"] !== API_KEY) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// Streamable HTTP transport with session management.
const transports = new Map<string, StreamableHTTPServerTransport>();

app.post("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  let transport = sessionId ? transports.get(sessionId) : undefined;

  if (!transport && isInitializeRequest(req.body)) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        transports.set(id, transport!);
      },
    });
    transport.onclose = () => {
      if (transport!.sessionId) transports.delete(transport!.sessionId);
    };
    await buildServer().connect(transport);
  }

  if (!transport) {
    return res
      .status(400)
      .json({ jsonrpc: "2.0", error: { code: -32000, message: "No valid session" }, id: null });
  }

  await transport.handleRequest(req, res, req.body);
});

// SSE stream + session teardown for the Streamable HTTP transport.
const sessionRoute = async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) return res.status(400).send("No valid session");
  await transport.handleRequest(req, res);
};
app.get("/mcp", sessionRoute);
app.delete("/mcp", sessionRoute);

const CDP = process.env.OBSCURA_CDP_URL || "ws://127.0.0.1:9222";

const httpServer = app.listen(PORT, async () => {
  console.log(`mcp-browser (MCP/HTTP) listening on :${PORT}/mcp`);
  // Best-effort eager connect; if Obscura isn't up yet, tools reconnect on demand.
  try {
    await initBrowser();
    console.log(`connected to Obscura at ${CDP}`);
  } catch {
    console.warn(`Obscura not reachable at ${CDP} yet — will connect on first tool call`);
  }
});

async function stop() {
  await shutdown();
  httpServer.close(() => process.exit(0));
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
