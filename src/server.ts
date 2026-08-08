import express, { Request, Response, NextFunction } from "express";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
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
  redact,
  redactUrl,
  type WaitUntil,
  type TrafficEntry,
  type CookieInput,
} from "./browser";
import { logger, requestContext, boundLogger } from "./logger";
import * as metrics from "./metrics";
import { maybeInitOtel } from "./otel";

const WAIT_UNTIL = z.enum(["load", "domcontentloaded", "networkidle"]);

// Shared across every ref-consuming tool description below (P3) — one
// source of truth for the rule instead of seven near-duplicate sentences.
const REF_LIFECYCLE_NOTE =
  "Refs come from `snapshot`. Any mutation (click, type, navigate, etc.) invalidates them — re-snapshot after each mutation.";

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
  // input shape. Also: uniform metrics + structured-log wrap around every
  // handler — count, time, and log per invocation, with a `status` label
  // that distinguishes success from error for alerting.
  function registerTool<TArgs>(
    name: string,
    toolConfig: unknown,
    handler: (args: TArgs) => unknown | Promise<unknown>
  ): void {
    const wrapped = async (args: TArgs) => {
      const start = process.hrtime.bigint();
      const log = boundLogger({ toolName: name });
      try {
        const out = await handler(args);
        const dur = Number(process.hrtime.bigint() - start) / 1e9;
        metrics.toolCalls.inc({ tool: name, status: "ok" });
        metrics.toolDurationSeconds.observe({ tool: name }, dur);
        log.debug({ durSec: dur }, "tool ok");
        return out;
      } catch (err) {
        const dur = Number(process.hrtime.bigint() - start) / 1e9;
        metrics.toolCalls.inc({ tool: name, status: "error" });
        metrics.toolDurationSeconds.observe({ tool: name }, dur);
        log.warn({ durSec: dur, err: redact(err) }, "tool error");
        throw err;
      }
    };
    (server.registerTool as any)(name, toolConfig, wrapped);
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

  registerTool<{ urlContains?: string; resourceType?: string; limit?: number; tabId?: string }>(
    "get_traffic",
    {
      title: "Get traffic",
      description:
        "Return the currently accumulated request/response log (since the last clear/analyze). Optionally filter by substring or resource type.",
      inputSchema: {
        urlContains: z.string().optional(),
        resourceType: z.string().optional(),
        limit: z.number().int().min(1).max(2000).optional().describe("max requests returned (default 200)"),
        tabId: z.string().optional().describe("Defaults to the active tab"),
      },
    },
    async ({ urlContains, resourceType, limit, tabId }) => {
      const session = await getSession(sessionId);
      let entries = session.getTraffic(tabId);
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

  // -------------------------------------------------------------------
  // Accessibility snapshot + ref-driven interaction (P3). Additive: the
  // CSS-selector tools above (click, wait_for_selector) are untouched.
  // -------------------------------------------------------------------

  registerTool<Record<string, never>>(
    "snapshot",
    {
      title: "Accessibility snapshot",
      description:
        "Capture an accessibility-tree snapshot of the current page as text, with a stable `ref` (e.g. `e3`) on " +
        "every addressable node. Use refs with click_ref/type/fill/hover_ref/select_option/drag/wait_for_ref " +
        "instead of brittle CSS selectors. " +
        REF_LIFECYCLE_NOTE,
      inputSchema: {},
    },
    async () => {
      const session = await getSession(sessionId);
      return { content: [{ type: "text" as const, text: await session.snapshot() }] };
    }
  );

  registerTool<{ ref: string; timeoutMs?: number }>(
    "click_ref",
    {
      title: "Click (by ref)",
      description: `Click the element identified by a snapshot ref. ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        ref: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ ref, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.clickRef(ref, timeoutMs ?? 5000));
    }
  );

  registerTool<{ ref?: string; text: string; clear?: boolean; pressEnter?: boolean; timeoutMs?: number }>(
    "type",
    {
      title: "Type text",
      description:
        "Type text via the keyboard, one key event at a time (fires real keydown/input/keyup listeners, unlike " +
        "`fill`). With `ref`, types into that element; without it, types at whatever currently has focus. " +
        REF_LIFECYCLE_NOTE,
      inputSchema: {
        ref: z.string().optional(),
        text: z.string(),
        clear: z.boolean().optional().describe("Clear the target's existing content first"),
        pressEnter: z.boolean().optional().describe("Press Enter after typing"),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ ref, text: inputText, clear, pressEnter, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.typeText(ref, inputText, { clear, pressEnter }, timeoutMs ?? 5000));
    }
  );

  registerTool<{ ref: string; value: string; timeoutMs?: number }>(
    "fill",
    {
      title: "Fill",
      description: `Set a form field's value directly (faster than \`type\`, but skips per-key events). ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        ref: z.string(),
        value: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ ref, value, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.fillRef(ref, value, timeoutMs ?? 5000));
    }
  );

  registerTool<{ ref: string; timeoutMs?: number }>(
    "hover_ref",
    {
      title: "Hover (by ref)",
      description: `Hover the mouse over the element identified by a snapshot ref. ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        ref: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ ref, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.hoverRef(ref, timeoutMs ?? 5000));
    }
  );

  registerTool<{ ref: string; values: string[]; timeoutMs?: number }>(
    "select_option",
    {
      title: "Select option",
      description: `Select one or more options in a <select> identified by a snapshot ref. ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        ref: z.string(),
        values: z.array(z.string()).min(1),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ ref, values, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.selectOption(ref, values, timeoutMs ?? 5000));
    }
  );

  registerTool<{ key: string }>(
    "press_key",
    {
      title: "Press key",
      description:
        "Press a keyboard key or chord at whatever element currently has focus, e.g. `Enter`, `Escape`, `Control+A`.",
      inputSchema: { key: z.string() },
    },
    async ({ key }) => {
      const session = await getSession(sessionId);
      return text(await session.pressKey(key));
    }
  );

  registerTool<{ fromRef: string; toRef: string; timeoutMs?: number }>(
    "drag",
    {
      title: "Drag",
      description: `Drag the element at \`fromRef\` onto the element at \`toRef\`. ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        fromRef: z.string(),
        toRef: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ fromRef, toRef, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.dragRef(fromRef, toRef, timeoutMs ?? 5000));
    }
  );

  registerTool<{ ref: string; state?: "attached" | "visible" | "hidden" | "detached"; timeoutMs?: number }>(
    "wait_for_ref",
    {
      title: "Wait for ref",
      description: `Wait for the element identified by a snapshot ref to reach a given state. ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        ref: z.string(),
        state: z
          .enum(["attached", "visible", "hidden", "detached"])
          .optional()
          .describe("attached | visible | hidden | detached (default visible)"),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ ref, state, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.waitForRef(ref, state ?? "visible", timeoutMs ?? 5000));
    }
  );

  registerTool<{ text: string; timeoutMs?: number }>(
    "wait_for_text",
    {
      title: "Wait for text",
      description: "Wait for the given text to appear (and be visible) anywhere on the page.",
      inputSchema: {
        text: z.string(),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ text: awaitedText, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.waitForText(awaitedText, timeoutMs ?? 5000));
    }
  );

  registerTool<{ state?: WaitUntil; timeoutMs?: number }>(
    "wait_for_load_state",
    {
      title: "Wait for load state",
      description: "Wait for the page to reach a given load state.",
      inputSchema: {
        state: WAIT_UNTIL.optional().describe("load | domcontentloaded | networkidle (default load)"),
        timeoutMs: z.number().int().min(0).max(60000).optional(),
      },
    },
    async ({ state, timeoutMs }) => {
      const session = await getSession(sessionId);
      return text(await session.waitForLoadState(state ?? "load", timeoutMs ?? config.navTimeoutMs));
    }
  );

  registerTool<Record<string, never>>(
    "back",
    { title: "Back", description: "Navigate back in browser history.", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      return text(await session.back());
    }
  );

  registerTool<Record<string, never>>(
    "forward",
    { title: "Forward", description: "Navigate forward in browser history.", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      return text(await session.forward());
    }
  );

  registerTool<Record<string, never>>(
    "reload",
    { title: "Reload", description: "Reload the current page.", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      return text(await session.reload());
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

  registerTool<{ ref?: string }>(
    "extract_text",
    {
      title: "Extract text",
      description:
        "Return whitespace-normalized visible text: the whole page, or a single element when `ref` is given. " +
        REF_LIFECYCLE_NOTE,
      inputSchema: { ref: z.string().optional() },
    },
    async ({ ref }) => {
      const session = await getSession(sessionId);
      return { content: [{ type: "text" as const, text: await session.extractText(ref) }] };
    }
  );

  registerTool<{ ref?: string }>(
    "extract_markdown",
    {
      title: "Extract markdown",
      description:
        "Convert the page (or a single element when `ref` is given) to Markdown. " + REF_LIFECYCLE_NOTE,
      inputSchema: { ref: z.string().optional() },
    },
    async ({ ref }) => {
      const session = await getSession(sessionId);
      return { content: [{ type: "text" as const, text: await session.extractMarkdown(ref) }] };
    }
  );

  registerTool<{ since?: number; tabId?: string }>(
    "console_log",
    {
      title: "Console log",
      description:
        "Return buffered browser console messages and uncaught page errors, optionally only those after a given " +
        "event id (the `id` of the last-seen entry) — omit to get everything currently buffered.",
      inputSchema: {
        since: z.number().int().min(0).optional(),
        tabId: z.string().optional().describe("Defaults to the active tab"),
      },
    },
    async ({ since, tabId }) => {
      const session = await getSession(sessionId);
      return text(await session.consoleLog(since, tabId));
    }
  );

  // -------------------------------------------------------------------
  // Multi-tab (P4). Additive: every pre-existing tool keeps operating on
  // whatever tab is active; these are the only tools that manage tabs.
  // -------------------------------------------------------------------

  registerTool<{ url?: string }>(
    "new_tab",
    {
      title: "New tab",
      description: "Open a new browser tab, optionally navigating it to a URL. The new tab becomes active.",
      inputSchema: { url: z.string().url().optional() },
    },
    async ({ url }) => {
      const session = await getSession(sessionId);
      return text(await session.newTab(url));
    }
  );

  registerTool<Record<string, never>>(
    "list_tabs",
    { title: "List tabs", description: "List all open tabs in this session.", inputSchema: {} },
    async () => {
      const session = await getSession(sessionId);
      return text(await session.listTabs());
    }
  );

  registerTool<{ tabId: string }>(
    "switch_tab",
    {
      title: "Switch tab",
      description: "Make the given tab the active tab — subsequent tool calls (click, snapshot, navigate, ...) target it.",
      inputSchema: { tabId: z.string() },
    },
    async ({ tabId }) => {
      const session = await getSession(sessionId);
      return text(session.switchTab(tabId));
    }
  );

  registerTool<{ tabId: string }>(
    "close_tab",
    {
      title: "Close tab",
      description: "Close the given tab. Refuses to close the last remaining tab in the session.",
      inputSchema: { tabId: z.string() },
    },
    async ({ tabId }) => {
      const session = await getSession(sessionId);
      return text(await session.closeTab(tabId));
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

  registerTool<{
    ref?: string;
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
    format?: "png" | "jpeg";
    quality?: number;
  }>(
    "screenshot",
    {
      title: "Screenshot",
      description:
        "Capture a screenshot of the current page, or a single element when `ref` is given. Zero-arg call " +
        "returns a full-viewport PNG, same as before P4.",
      inputSchema: {
        ref: z.string().optional().describe(`Snapshot ref — screenshot just that element. ${REF_LIFECYCLE_NOTE}`),
        fullPage: z.boolean().optional().describe("Capture the full scrollable page, not just the viewport (ignored with ref)"),
        clip: z
          .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
          .optional()
          .describe("Pixel region to capture (ignored with ref)"),
        format: z.enum(["png", "jpeg"]).optional().describe("Default png"),
        quality: z.number().int().min(0).max(100).optional().describe("jpeg only, 0-100"),
      },
    },
    async ({ ref, fullPage, clip, format, quality }) => {
      const session = await getSession(sessionId);
      const { data, mimeType } = await session.screenshot({ ref, fullPage, clip, format, quality });
      return { content: [{ type: "image" as const, data, mimeType }] };
    }
  );

  // -------------------------------------------------------------------
  // Downloads / uploads / PDF (P4).
  // -------------------------------------------------------------------

  registerTool<{ tabId?: string }>(
    "download_file",
    {
      title: "Download file",
      description:
        "Return the most recently downloaded file in a tab (default: the active tab) as base64. Errors if no " +
        "download has happened in that tab yet, or returns {error, sizeBytes} instead of the content if the file " +
        "exceeds MAX_DOWNLOAD_BYTES.",
      inputSchema: { tabId: z.string().optional().describe("Defaults to the active tab") },
    },
    async ({ tabId }) => {
      const session = await getSession(sessionId);
      return text(await session.downloadFile(tabId));
    }
  );

  registerTool<{ ref: string; files: { name: string; contentBase64: string; mimeType?: string }[] }>(
    "upload",
    {
      title: "Upload files",
      description:
        `Upload one or more in-memory files into a <input type=file> identified by a snapshot ref. ${REF_LIFECYCLE_NOTE}`,
      inputSchema: {
        ref: z.string(),
        files: z
          .array(
            z.object({
              name: z.string(),
              contentBase64: z.string(),
              mimeType: z.string().optional(),
            })
          )
          .min(1),
      },
    },
    async ({ ref, files }) => {
      const session = await getSession(sessionId);
      return text(await session.upload({ ref, files }));
    }
  );

  const PDF_FORMAT = z.enum(["A4", "Letter", "Legal", "Tabloid", "Ledger", "A0", "A1", "A2", "A3", "A5", "A6"]);

  registerTool<{ format?: string; landscape?: boolean }>(
    "pdf",
    {
      title: "Print to PDF",
      description:
        "Render the current page to a PDF. Chromium-only; the stealth backend may refuse depending on how it " +
        "patches Chromium's print pipeline.",
      inputSchema: {
        format: PDF_FORMAT.optional().describe("Paper size, default Letter"),
        landscape: z.boolean().optional(),
      },
    },
    async ({ format, landscape }) => {
      const session = await getSession(sessionId);
      return text(await session.pdf({ format, landscape }));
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

    registerTool<Record<string, never>>(
      "save_state",
      {
        title: "Save state",
        description:
          "Export the browser context's storage state (cookies + a per-origin localStorage inventory) as a JSON " +
          "string. Pass the result to load_state (in this or another session) to restore cookies.",
        inputSchema: {},
      },
      async () => {
        const session = await getSession(sessionId);
        return { content: [{ type: "text" as const, text: await session.saveState() }] };
      }
    );

    registerTool<{ state: string }>(
      "load_state",
      {
        title: "Load state",
        description:
          "Restore cookies from a JSON storageState string produced by save_state. localStorage is not restored " +
          "(see save_state) — only cookie-based sessions round-trip.",
        inputSchema: { state: z.string() },
      },
      async ({ state }) => {
        const session = await getSession(sessionId);
        return text(await session.loadState(state));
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

// Sliding-window rate limiter, keyed by client IP, LRU-capped at
// config.rateLimitMaxIps via Map's insertion-order semantics (oldest key is
// always Map.keys().next().value). The reaper below still sweeps
// time-expired buckets every 60s; the cap is a hard backstop that bounds
// memory even under a flood of spoofed IPs that outpaces the sweep.
const rateBuckets = new Map<string, number[]>();

// Exported for selftest.ts; not otherwise used outside this module.
export function rateLimited(ip: string): boolean {
  const now = Date.now();
  const windowStart = now - config.rateLimitWindowMs;
  let hits = rateBuckets.get(ip);
  if (hits) {
    rateBuckets.delete(ip); // move to end (most-recently-used)
  } else {
    hits = [];
    if (rateBuckets.size >= config.rateLimitMaxIps) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest !== undefined) rateBuckets.delete(oldest);
    }
  }
  rateBuckets.set(ip, hits);
  while (hits.length > 0 && hits[0] < windowStart) hits.shift();
  if (hits.length >= config.rateLimitMax) return true;
  hits.push(now);
  return false;
}

// Exported for selftest.ts; not otherwise used outside this module.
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

// Rate-limit + auth run before body parsing, so an unauthenticated caller
// can't spend a JSON-parse pass on every brute-force attempt. /live, /ready,
// /health (alias), and /metrics stay unauthenticated: they're the ops layer
// and pointing a Prom scraper at an auth header is a real papercut. Bind a
// request id per authenticated call so every log line downstream is
// grep-scoped to one request.
const OPEN_PATHS = new Set(["/health", "/live", "/ready", "/metrics"]);

app.use((req: Request, res: Response, next: NextFunction) => {
  if (OPEN_PATHS.has(req.path)) return next();
  if (rateLimited(clientIp(req))) {
    metrics.rateLimitHits.inc();
    return res.status(429).json({ error: "rate limit exceeded" });
  }
  const provided = req.headers["x-api-key"];
  if (typeof provided !== "string" || !safeEqual(provided, config.apiKey)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  const reqId = (req.headers["x-request-id"] as string) || randomUUID();
  res.setHeader("x-request-id", reqId);
  requestContext.run({ reqId, sessionId: req.headers["mcp-session-id"] as string | undefined }, () => next());
});

app.use(express.json({ limit: "10mb" }));

// Streamable HTTP transport with session management (finding 16: bounded,
// with idle reaping and a hard session cap).
interface SessionRecord {
  transport: StreamableHTTPServerTransport;
  lastActivity: number;
}
const transports = new Map<string, SessionRecord>();

// Split health endpoints: /live = the process itself is up (used by
// Kubernetes liveness / systemd), /ready = the browser is connected and this
// server can actually serve tool calls (used by readiness / load balancers).
// /health is kept as an alias mirroring the /ready contract so external
// probes don't need to change on this release.
app.get("/live", (_req, res) => {
  res.status(200).json({ ok: true });
});

app.get("/ready", (_req, res) => {
  const connected = isBrowserConnected();
  metrics.sessionsActive.set(transports.size);
  res.status(connected ? 200 : 503).json({ ok: connected, sessions: transports.size });
});

app.get("/health", (_req, res) => {
  const connected = isBrowserConnected();
  metrics.sessionsActive.set(transports.size);
  res.status(connected ? 200 : 503).json({ ok: connected, sessions: transports.size });
});

app.get("/metrics", (_req, res) => {
  metrics.sessionsActive.set(transports.size);
  res.setHeader("content-type", "text/plain; version=0.0.4");
  res.status(200).send(metrics.render());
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
          metrics.sessionsActive.set(transports.size);
          closeSession(id).catch((err) => logger.error({ sessionId: id, err: redact(err) }, "closeSession failed"));
        }
      };
    } else {
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "No valid session" }, id: null });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error({ err: redact(err) }, "/mcp POST error");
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
    logger.error({ method: req.method, err: redact(err) }, "/mcp session route error");
    if (!res.headersSent) res.status(500).send("Internal server error");
  }
};
app.get("/mcp", sessionRoute);
app.delete("/mcp", sessionRoute);

// Exported so scripts/gen-tool-docs.ts can spin up a throwaway McpServer to
// enumerate every registerTool call without booting the HTTP layer.
export { buildServer };

// Additive export surface for src/e2e/harness.ts (P2 end-to-end harness):
// lets the harness import the built `app`, drive its own app.listen() on an
// ephemeral port, and tear down live MCP sessions + the shared browser
// connection between test runs. Does not change any existing behavior —
// the process-boot block below (app.listen on config.port, signal handlers,
// the reaper) stays gated behind `require.main === module` and is still the
// only place that runs it.
export { app, transports, shutdown };

// Boot logic extracted so src/cli.ts can trigger it after arg parsing / config
// overlay. Still called directly when server.ts is invoked as the process
// entrypoint (e.g. `node dist/server.js`) — preserves the pre-P5 boot path.
export function boot(): void {
  maybeInitOtel();

  // Idle-session reaper + rate-bucket sweep, on an unref'd timer so it never
  // keeps the process alive on its own.
  const REAP_INTERVAL_MS = 60000;
  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [id, record] of transports) {
      if (now - record.lastActivity > config.sessionTtlMs) {
        logger.warn({ sessionId: id }, "reaping idle session");
        record.transport.close().catch((err) => logger.error({ sessionId: id, err: redact(err) }, "reap close failed"));
      }
    }
    const windowStart = now - config.rateLimitWindowMs;
    for (const [ip, hits] of rateBuckets) {
      while (hits.length > 0 && hits[0] < windowStart) hits.shift();
      if (hits.length === 0) rateBuckets.delete(ip);
    }
    metrics.sessionsActive.set(transports.size);
  }, REAP_INTERVAL_MS);
  reaper.unref();

  process.on("unhandledRejection", (reason) => {
    logger.error({ err: redact(reason) }, "unhandledRejection");
  });
  process.on("uncaughtException", (err) => {
    logger.error({ err: redact(err) }, "uncaughtException");
    // State after an uncaught exception is not trustworthy — exit and let the
    // container's restart policy bring up a clean process.
    process.exit(1);
  });

  const httpServer = app.listen(config.port, async () => {
    logger.info({ port: config.port, path: "/mcp" }, "mcp-browser HTTP listening");
    try {
      await connectBrowser();
      logger.info({ cdpUrl: redactUrl(config.cdpUrl) }, "connected to CDP backend");
    } catch {
      logger.warn({ cdpUrl: redactUrl(config.cdpUrl) }, "CDP backend not reachable yet — will connect on first tool call");
    }
  });

  let shuttingDown = false;
  const stop = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs: config.shutdownTimeoutMs }, "graceful shutdown exceeded, forcing exit");
      process.exit(1);
    }, config.shutdownTimeoutMs);

    clearInterval(reaper);
    for (const record of transports.values()) {
      await record.transport.close().catch(() => {});
    }
    await shutdown().catch((err) => logger.error({ err: redact(err) }, "browser shutdown() failed"));

    httpServer.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

// stdio entrypoint (P6). Skips the HTTP layer entirely — no app.listen, no
// rate limiter, no reaper (a single JSON-RPC pipe = one implicit session).
// The auth middleware is HTTP-only so the missing/dummy API_KEY does not
// bite here. Browser connects lazily on first tool call, same as HTTP.
export async function bootStdio(): Promise<void> {
  maybeInitOtel();
  const server = buildServer("stdio");
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("mcp-browser stdio transport ready");

  const stop = async (signal: string) => {
    logger.info({ signal }, "shutting down (stdio)");
    await transport.close().catch(() => {});
    await shutdown().catch((err) => logger.error({ err: redact(err) }, "browser shutdown() failed"));
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
  transport.onclose = () => void stop("stdio-closed");
}

// Direct-run path preserved so `node dist/server.js` still works. The
// preferred entry (npm bin, --stdio, --config, etc.) is `node dist/cli.js`.
if (require.main === module) {
  boot();
}
