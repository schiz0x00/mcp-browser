// Hand-rolled Prometheus text-format metrics. 6 counters + 1 histogram, per
// P5 spec. No prom-client dep — the format is ~40 LOC to emit and prom-client
// earns its keep at 50+ metrics or when you need push-gateway. Not here.
//
// ponytail: process-wide state, single scrape endpoint. Upgrade path if we
// ever need labels beyond the two below or a push gateway: swap in prom-client
// and delete this file — the interface (inc*, observe*, render) is small.

type LabelPairs = Record<string, string>;

function labelKey(labels: LabelPairs): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}="${escapeLabel(labels[k])}"`).join(",");
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

class Counter {
  readonly name: string;
  readonly help: string;
  readonly values = new Map<string, number>();
  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }
  inc(labels: LabelPairs = {}, delta = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + delta);
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const [key, v] of this.values) {
        lines.push(key ? `${this.name}{${key}} ${v}` : `${this.name} ${v}`);
      }
    }
    return lines.join("\n");
  }
}

class Gauge {
  readonly name: string;
  readonly help: string;
  private v = 0;
  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }
  set(v: number): void {
    this.v = v;
  }
  render(): string {
    return `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} gauge\n${this.name} ${this.v}`;
  }
}

// Fixed bucket set covering sub-ms lookups through 30s browser navigations.
const HIST_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

class Histogram {
  readonly name: string;
  readonly help: string;
  readonly labelNames: string[];
  private readonly series = new Map<
    string,
    { labels: LabelPairs; counts: number[]; sum: number; total: number }
  >();
  constructor(name: string, help: string, labelNames: string[] = []) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
  }
  observe(labels: LabelPairs, value: number): void {
    const key = labelKey(labels);
    let s = this.series.get(key);
    if (!s) {
      s = { labels: { ...labels }, counts: new Array(HIST_BUCKETS.length).fill(0), sum: 0, total: 0 };
      this.series.set(key, s);
    }
    for (let i = 0; i < HIST_BUCKETS.length; i++) {
      if (value <= HIST_BUCKETS[i]) s.counts[i]++;
    }
    s.sum += value;
    s.total++;
  }
  render(): string {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, counts, sum, total } of this.series.values()) {
      const base = labelKey(labels);
      for (let i = 0; i < HIST_BUCKETS.length; i++) {
        const le = HIST_BUCKETS[i].toString();
        const l = base ? `${base},le="${le}"` : `le="${le}"`;
        out.push(`${this.name}_bucket{${l}} ${counts[i]}`);
      }
      const lInf = base ? `${base},le="+Inf"` : `le="+Inf"`;
      out.push(`${this.name}_bucket{${lInf}} ${total}`);
      out.push(base ? `${this.name}_sum{${base}} ${sum}` : `${this.name}_sum ${sum}`);
      out.push(base ? `${this.name}_count{${base}} ${total}` : `${this.name}_count ${total}`);
    }
    return out.join("\n");
  }
}

// Per P5 spec.
export const toolCalls = new Counter("mcp_tool_calls_total", "MCP tool invocations, labeled by tool and status");
export const ssrfBlocks = new Counter("mcp_ssrf_blocks_total", "Requests blocked by the SSRF guard");
export const rateLimitHits = new Counter("mcp_rate_limit_hits_total", "Requests rejected by the rate limiter");
export const browserReconnects = new Counter("mcp_browser_reconnects_total", "CDP reconnect attempts");
export const downloadBytes = new Counter("mcp_download_bytes_total", "Total bytes returned by download_file");
export const sessionsActive = new Gauge("mcp_sessions_active", "Current live MCP sessions");
export const toolDurationSeconds = new Histogram(
  "mcp_tool_duration_seconds",
  "MCP tool call latency in seconds",
  ["tool"]
);

export function render(): string {
  return (
    [
      toolCalls,
      ssrfBlocks,
      rateLimitHits,
      browserReconnects,
      downloadBytes,
      sessionsActive,
      toolDurationSeconds,
    ]
      .map((m) => m.render())
      .join("\n") + "\n"
  );
}
