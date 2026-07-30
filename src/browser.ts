import { chromium, Browser, BrowserContext, Page, Request } from "playwright-core";

const CDP_URL = process.env.OBSCURA_CDP_URL || "ws://127.0.0.1:9222";

let browser: Browser | undefined;
let context: BrowserContext | undefined;
let page: Page | undefined;

export interface TrafficEntry {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  sizeBytes?: number;
  timingMs?: number;
  failure?: string;
  startedAt: number;
  finishedAt?: number;
}

let traffic: TrafficEntry[] = [];
let counter = 0;
const byRequest = new WeakMap<Request, TrafficEntry>();

function attachListeners(p: Page) {
  p.on("request", (request) => {
    const entry: TrafficEntry = {
      id: ++counter,
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      requestHeaders: request.headers(),
      postData: request.postData() ?? undefined,
      startedAt: Date.now(),
    };
    byRequest.set(request, entry);
    traffic.push(entry);
  });

  p.on("response", async (response) => {
    const entry = byRequest.get(response.request());
    if (!entry) return;
    entry.status = response.status();
    entry.statusText = response.statusText();
    try {
      entry.responseHeaders = await response.allHeaders();
      const cl = entry.responseHeaders["content-length"];
      if (cl) entry.sizeBytes = Number(cl);
      entry.mimeType = entry.responseHeaders["content-type"];
    } catch {
      /* response can be gone after a redirect/navigation */
    }
  });

  p.on("requestfinished", (request) => {
    const entry = byRequest.get(request);
    if (!entry) return;
    const t = request.timing();
    if (t && t.responseEnd >= 0) entry.timingMs = Math.round(t.responseEnd);
    entry.finishedAt = Date.now();
  });

  p.on("requestfailed", (request) => {
    const entry = byRequest.get(request);
    if (!entry) return;
    entry.failure = request.failure()?.errorText ?? "unknown";
    entry.finishedAt = Date.now();
  });
}

/** Connect Playwright to a running Obscura CDP endpoint. */
export async function initBrowser(): Promise<void> {
  browser = await chromium.connectOverCDP(CDP_URL);
  context = browser.contexts()[0] ?? (await browser.newContext());
  page = context.pages()[0] ?? (await context.newPage());
  attachListeners(page);
}

async function ensurePage(): Promise<Page> {
  if (browser && browser.isConnected() && page && !page.isClosed()) return page;
  await initBrowser();
  return page!;
}

export async function navigate(
  url: string,
  waitUntil: "load" | "domcontentloaded" | "networkidle" = "domcontentloaded"
) {
  const p = await ensurePage();
  const resp = await p.goto(url, { waitUntil });
  return { ok: true, url: p.url(), status: resp?.status() ?? null };
}

export async function click(selector: string) {
  const p = await ensurePage();
  await p.click(selector);
  return { ok: true };
}

export async function getHtml() {
  const p = await ensurePage();
  return p.content();
}

export async function evaluate(script: string) {
  const p = await ensurePage();
  return p.evaluate(script);
}

export async function screenshot(): Promise<string> {
  const p = await ensurePage();
  const buf = await p.screenshot({ type: "png" });
  return buf.toString("base64");
}

export function clearTraffic() {
  traffic = [];
}

export function getTraffic(): TrafficEntry[] {
  return traffic;
}

/** Navigate fresh and capture the full request/response log for that page load. */
export async function analyzeTraffic(
  url: string,
  waitUntil: "load" | "domcontentloaded" | "networkidle" = "networkidle",
  settleMs = 1500
) {
  const p = await ensurePage();
  clearTraffic();
  const resp = await p.goto(url, { waitUntil });
  await p.waitForTimeout(settleMs);
  return {
    finalUrl: p.url(),
    documentStatus: resp?.status() ?? null,
    summary: summarize(traffic),
    requests: traffic,
  };
}

export function summarize(entries: TrafficEntry[]) {
  const byResourceType: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const domains = new Set<string>();
  let totalBytes = 0;
  const failures: { url: string; failure: string }[] = [];

  for (const e of entries) {
    byResourceType[e.resourceType] = (byResourceType[e.resourceType] ?? 0) + 1;
    if (e.status) byStatus[String(e.status)] = (byStatus[String(e.status)] ?? 0) + 1;
    if (e.sizeBytes) totalBytes += e.sizeBytes;
    if (e.failure) failures.push({ url: e.url, failure: e.failure });
    try {
      domains.add(new URL(e.url).hostname);
    } catch {
      /* skip non-http urls (data:, blob:) */
    }
  }

  return {
    totalRequests: entries.length,
    byResourceType,
    byStatus,
    totalBytes,
    domains: [...domains].sort(),
    failures,
  };
}

export async function setCookies(cookies: Array<{name: string; value: string; domain: string; path?: string}>) {
  const ctx = context || (await ensurePage(), context)!;
  await ctx.addCookies(cookies.map(c => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || "/",
  })));
  return { ok: true, count: cookies.length };
}

export async function getCookies() {
  const ctx = context || (await ensurePage(), context)!;
  return await ctx.cookies();
}

export async function shutdown() {
  await browser?.close().catch(() => {});
}
