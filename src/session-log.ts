// The per-session activity log behind `get_session_log`: a bounded,
// in-memory record of tool calls made in one MCP session, with a redacted
// argument SUMMARY per call. Pure (no browser/config dependencies) so the
// summarizer's never-record rules are unit-tested in
// src/session-log.test.ts. Entry storage lives in BrowserSession; the
// recording itself happens in the registerTool wrapper in src/tools.ts.
import { truncateChars } from "./analysis";
import { isCredentialParamName, redactUrl, redactUrlsInText } from "./redact";

/** One recorded tool call. `args` is a redacted summary (see
 * `summarizeToolArgs`), never the caller's raw arguments: secret-bearing
 * VALUES (cookie values, typed/filled text, an evaluate script, request
 * and mock bodies, a load_state string, profile contents) do not appear
 * in it at all — only their counts/lengths/names where those are safe. */
export interface SessionLogEntry {
  id: number;
  ts: number;
  tool: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  args: Record<string, unknown>;
}

export interface SessionLogQuery {
  since?: number;
  tool?: string;
  failedOnly?: boolean;
  limit?: number;
}

const MAX_SUMMARY_STRING = 100;
const MAX_SUMMARY_ITEMS = 20;

/** The bounded per-session log: oldest entries drop past the cap, ids are
 * monotonic so `since` pagination works across evictions. */
export class SessionLogStore {
  private entries: SessionLogEntry[] = [];
  private nextId = 1;

  constructor(private readonly cap: number) {}

  record(entry: Omit<SessionLogEntry, "id" | "ts"> & { ts?: number }): SessionLogEntry {
    // Bound the error BEFORE redaction (a generated multi-MB error
    // message must not make the redactor scan it all to keep 300 chars),
    // and bound the retained args summary by serialized size — the
    // summarizer's per-field caps can still compose into a large nested
    // structure from raw (pre-validation) arguments, and 500 retained
    // entries must not become hundreds of MB of heap.
    let boundedArgs = entry.args;
    try {
      const serialized = JSON.stringify(entry.args ?? {});
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > 8192) boundedArgs = { truncatedSummary: true, summaryBytes: bytes };
    } catch {
      boundedArgs = { truncatedSummary: true };
    }
    const stored: SessionLogEntry = {
      id: this.nextId++,
      ts: entry.ts ?? Date.now(),
      tool: entry.tool,
      ok: entry.ok,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      ...(entry.error !== undefined ? { error: truncateChars(redactUrlsInText(entry.error.slice(0, 8192)), 300) } : {}),
      args: boundedArgs,
    };
    this.entries.push(stored);
    while (this.entries.length > this.cap) this.entries.shift();
    return stored;
  }

  /** Entries with id > `since` (default: everything held), optionally for
   * one tool or failures only, newest last, capped at `limit` (the most
   * recent matches). */
  query(query: SessionLogQuery = {}): SessionLogEntry[] {
    const limit = Math.min(500, Math.max(1, Math.trunc(query.limit ?? 100) || 100));
    const since = query.since ?? 0;
    const matched = this.entries.filter(
      (e) => e.id > since && (query.tool === undefined || e.tool === query.tool) && (!query.failedOnly || !e.ok)
    );
    return matched.slice(-limit).map((e) => ({ ...e, args: { ...e.args } }));
  }
}

// --- argument summarization ----------------------------------------------------

// The default-deny allowlist: a field is recorded only when its tool lists
// it here (or a special handler below records a safe stand-in for it).
// Anything not listed is dropped, so a tool added later records nothing
// until someone deliberately allows fields for it.
const ALLOWED_FIELDS: Record<string, readonly string[]> = {
  navigate: ["url", "waitUntil"],
  analyze_traffic: ["url", "waitUntil", "settleMs", "limit"],
  get_traffic: [
    "urlContains",
    "resourceType",
    "method",
    "statusMin",
    "statusMax",
    "failedOnly",
    "sinceId",
    "mimeContains",
    "limit",
    "tabId",
  ],
  get_response_body: ["id", "tabId"],
  wait_for_response: ["urlContains", "method", "status", "sinceId", "timeoutMs", "tabId"],
  clear_traffic: ["tabId"],
  add_request_rule: ["urlPattern", "resourceTypes", "action", "status", "contentType", "removeHeaders"],
  list_request_rules: [],
  remove_request_rule: ["id"],
  export_har: ["tabId", "urlContains", "includeBodies"],
  discover_api: ["tabId", "urlContains", "includeStatic", "limit"],
  export_request: ["id", "tabId", "format"],
  replay_request: ["id", "tabId", "method", "url", "removeHeaders", "timeoutMs"],
  audit_page: ["tabId"],
  performance_metrics: ["tabId"],
  click: ["selector", "timeoutMs"],
  wait_for_selector: ["selector", "timeoutMs"],
  query_elements: ["selector", "attributes", "limit"],
  snapshot: ["diff"],
  click_ref: ["ref", "timeoutMs"],
  hover_ref: ["ref", "timeoutMs"],
  scroll: ["ref", "to", "deltaX", "deltaY"],
  // `userAgent` and `geolocation` are deliberately NOT allowlisted: a
  // user-agent string is fingerprinting data and exact coordinates are the
  // caller's precise location; the emulate special handler records only a
  // length / presence stand-in for them.
  emulate: ["viewport", "colorScheme", "reducedMotion", "media", "locale", "timezoneId", "reset"],
  set_network_conditions: ["offline", "latencyMs", "downloadKbps", "uploadKbps", "cpuSlowdown", "preset"],
  // `values` is deliberately NOT allowlisted: a selected option value is
  // a filled form value (a security-question answer, a payment-method
  // identifier), so select_option is summarized by a special handler
  // recording ref + count only (mirroring fill_form). `press_key`'s key
  // and `wait_for_text`'s text are likewise not allowlisted — a key
  // sequence can be a typed password and waited-for text can be a
  // verification code — so their special handlers record lengths only.
  drag: ["fromRef", "toRef", "timeoutMs"],
  wait_for_ref: ["ref", "state", "timeoutMs"],
  wait_for_load_state: ["state", "timeoutMs"],
  back: [],
  forward: [],
  reload: [],
  get_html: [],
  extract_text: ["ref"],
  extract_markdown: ["ref"],
  extract_metadata: [],
  extract_table: ["ref", "index", "maxRows", "format"],
  console_log: ["since", "tabId"],
  get_dialogs: ["since", "tabId"],
  new_tab: ["url"],
  list_tabs: [],
  switch_tab: ["tabId"],
  close_tab: ["tabId"],
  screenshot: ["ref", "fullPage", "clip", "format", "quality"],
  download_file: ["tabId"],
  pdf: ["format", "landscape"],
  get_cookies: [],
  save_state: [],
  get_storage: ["kind", "key", "tabId"],
  save_profile: ["name"],
  load_profile: ["name"],
  delete_profile: ["name"],
  list_profiles: [],
  crawl: [
    "url",
    "maxPages",
    "maxDepth",
    "sameOrigin",
    "include",
    "exclude",
    "extract",
    "maxCharsPerPage",
    "respectRobots",
    "waitUntil",
    "delayMs",
    "timeBudgetMs",
  ],
  get_session_log: ["since", "tool", "failedOnly", "limit"],
};

// Keys whose values are never copied out of a nested allowed object
// either: the same secret-bearing spellings the special handlers refuse,
// in case one appears inside an allowed container (e.g. a replay header
// value rides in `headers`, handled specially below).
const SECRET_KEYS = new Set([
  "value",
  "values",
  "body",
  "script",
  "state",
  "text",
  "contentbase64",
  "prompttext",
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

// Fields whose value is (or contains) a URL fragment used for matching:
// a credential in them is still a credential. `urlContains` is the common
// case — a caller searches by "?token=…" and the token would otherwise be
// recorded verbatim and read back by get_session_log.
const URL_FRAGMENT_KEYS = new Set(["urlContains", "urlPattern", "include", "exclude", "selector"]);

/** Scrub credential parameter values from a URL (full or fragment): the
 * URL parser handles a whole URL, the regex handles a bare fragment or
 * substring ("?token=abc", "#access_token=x", "&sig=…") the parser cannot
 * make sense of on its own. */
function redactUrlFragment(value: string): string {
  // redactUrl's unparseable-input fallback cuts everything from the first
  // ?/# — right for a would-be URL, wrong for a path fragment like
  // "/api/items?page=2" whose non-credential params are fine to keep.
  // Only hand it absolute URLs and leading ?/# fragments; the regex below
  // scrubs credential params in everything else.
  const parsed =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("?") || value.startsWith("#") ? redactUrl(value) : value;
  // `;` separates assignments too (matrix parameters, cookie-style
  // fragments): without it a value like "a=1;token=x" would swallow the
  // nested assignment into the first value and never rescan it.
  // `?` is excluded from both charsets: a nested assignment after a `?`
  // inside a preceding value ("next=/cb?token=…") is matched as its own
  // assignment instead of being swallowed into that value.
  return parsed.replace(/(^|[?&#;])([^=\s?&#;]+)=([^&#;\s?]*)/g, (match, sep: string, name: string) =>
    isCredentialParamName(name) ? `${sep}${name}=[REDACTED]` : match
  );
}

function summarizeString(key: string, value: string): string {
  // URLs lose their credentials first (a token in a query string is still
  // a secret inside an otherwise-recordable URL), then the length cap.
  if (key === "url") return truncateChars(redactUrl(value), MAX_SUMMARY_STRING);
  if (URL_FRAGMENT_KEYS.has(key)) return truncateChars(redactUrlFragment(value), MAX_SUMMARY_STRING);
  return truncateChars(value, MAX_SUMMARY_STRING);
}

function summarizeValue(key: string, value: unknown, depth: number): unknown {
  if (typeof value === "string") return summarizeString(key, value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (depth > 3) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_SUMMARY_ITEMS).map((item) => summarizeValue(key, item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value as Record<string, unknown>).slice(0, MAX_SUMMARY_ITEMS)) {
      // Denylist plus the credential-param pattern: password/secret/
      // token/apiKey spellings inside a nested allowed object (raw
      // pre-validation args reach here via run_steps) are never copied.
      if (SECRET_KEYS.has(name.toLowerCase()) || isCredentialParamName(name)) continue;
      const summarized = summarizeValue(name, item, depth + 1);
      if (summarized !== undefined) out[truncateChars(name, MAX_SUMMARY_STRING)] = summarized;
    }
    return out;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_SUMMARY_ITEMS)
    .filter((item): item is string => typeof item === "string")
    .map((item) => truncateChars(item, MAX_SUMMARY_STRING));
}

function headerNames(value: unknown): string[] {
  if (!isRecord(value)) return [];
  // Header NAMES only: a header value can be a credential (Authorization).
  return Object.keys(value)
    .slice(0, MAX_SUMMARY_ITEMS)
    .map((name) => truncateChars(name, MAX_SUMMARY_STRING));
}

/**
 * The redacted argument summary recorded for one tool call. Default-deny:
 * unlisted tools summarize to `{}`, unlisted fields are dropped. URLs pass
 * through `redactUrl`, long strings truncate to 100 chars, and the
 * secret-bearing values listed on `SessionLogEntry` never appear — their
 * handlers record a count/length/name stand-in instead.
 */
export function summarizeToolArgs(tool: string, args: unknown): Record<string, unknown> {
  if (!isRecord(args)) return {};
  switch (tool) {
    case "evaluate":
      return typeof args.script === "string" ? { scriptLength: args.script.length } : {};
    case "type": {
      const out: Record<string, unknown> = {};
      if (typeof args.ref === "string") out.ref = summarizeString("ref", args.ref);
      out.textLength = typeof args.text === "string" ? args.text.length : 0;
      if (typeof args.clear === "boolean") out.clear = args.clear;
      if (typeof args.pressEnter === "boolean") out.pressEnter = args.pressEnter;
      if (typeof args.timeoutMs === "number") out.timeoutMs = args.timeoutMs;
      return out;
    }
    case "fill":
      return {
        ...(typeof args.ref === "string" ? { ref: summarizeString("ref", args.ref) } : {}),
        valueLength: typeof args.value === "string" ? args.value.length : 0,
        ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
      };
    case "fill_form": {
      // Field VALUES are what the caller is typing into the page (often a
      // credential); the refs and the field count are the record.
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const out: Record<string, unknown> = {
        fieldCount: fields.length,
        refs: fields
          .slice(0, MAX_SUMMARY_ITEMS)
          .map((f) => (isRecord(f) && typeof f.ref === "string" ? truncateChars(f.ref, MAX_SUMMARY_STRING) : ""))
          .filter((ref) => ref !== ""),
      };
      if (typeof args.submitRef === "string") out.submitRef = summarizeString("submitRef", args.submitRef);
      if (typeof args.timeoutMs === "number") out.timeoutMs = args.timeoutMs;
      return out;
    }
    case "set_cookies": {
      const cookies = Array.isArray(args.cookies) ? args.cookies : [];
      return {
        count: cookies.length,
        names: cookies
          .slice(0, MAX_SUMMARY_ITEMS)
          .map((c) => (isRecord(c) && typeof c.name === "string" ? truncateChars(c.name, MAX_SUMMARY_STRING) : ""))
          .filter((name) => name !== ""),
      };
    }
    case "set_storage": {
      const out: Record<string, unknown> = {};
      if (typeof args.kind === "string") out.kind = truncateChars(args.kind, MAX_SUMMARY_STRING);
      if (isRecord(args.entries)) out.entryKeys = stringList(Object.keys(args.entries));
      if (Array.isArray(args.remove)) out.remove = stringList(args.remove);
      if (typeof args.clear === "boolean") out.clear = args.clear;
      return out;
    }
    case "load_state":
      return typeof args.state === "string" ? { stateLength: args.state.length } : {};
    case "add_request_rule": {
      const out = summarizeAllowed(tool, args);
      if (typeof args.body === "string") out.bodyLength = args.body.length;
      const names = headerNames(args.headers);
      if (names.length > 0) out.headerNames = names;
      return out;
    }
    case "replay_request": {
      const out = summarizeAllowed(tool, args);
      if (typeof args.body === "string") out.bodyLength = args.body.length;
      const names = headerNames(args.headers);
      if (names.length > 0) out.headerNames = names;
      return out;
    }
    case "set_dialog_handler": {
      const out: Record<string, unknown> = {};
      if (typeof args.action === "string") out.action = truncateChars(args.action, MAX_SUMMARY_STRING);
      if (typeof args.once === "boolean") out.once = args.once;
      if (typeof args.promptText === "string") out.promptTextLength = args.promptText.length;
      return out;
    }
    case "upload": {
      const out: Record<string, unknown> = {};
      if (typeof args.ref === "string") out.ref = summarizeString("ref", args.ref);
      if (Array.isArray(args.files)) {
        // File NAMES and types only — never the base64 content.
        out.files = args.files.slice(0, MAX_SUMMARY_ITEMS).map((f) => {
          const file: Record<string, unknown> = {};
          if (isRecord(f) && typeof f.name === "string") file.name = truncateChars(f.name, MAX_SUMMARY_STRING);
          if (isRecord(f) && typeof f.mimeType === "string")
            file.mimeType = truncateChars(f.mimeType, MAX_SUMMARY_STRING);
          return file;
        });
      }
      return out;
    }
    case "select_option": {
      const out: Record<string, unknown> = {};
      if (typeof args.ref === "string") out.ref = summarizeString("ref", args.ref);
      out.valueCount = Array.isArray(args.values) ? args.values.length : 0;
      if (typeof args.timeoutMs === "number") out.timeoutMs = args.timeoutMs;
      return out;
    }
    case "press_key":
      // The key itself is not recorded: a per-character key sequence can
      // reconstruct typed text (a password field has focus). Only its
      // length stands in, mirroring `type`.
      return {
        keyLength: typeof args.key === "string" ? args.key.length : 0,
        ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
      };
    case "wait_for_text":
      // The waited-for text may be a token displayed by the page; only its
      // length is recorded, like `type`'s text.
      return {
        textLength: typeof args.text === "string" ? args.text.length : 0,
        ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
      };
    case "emulate": {
      const out = summarizeAllowed(tool, args);
      if (typeof args.userAgent === "string") out.userAgentLength = args.userAgent.length;
      if (isRecord(args.geolocation)) out.geolocationPresent = true;
      return out;
    }
    case "run_steps": {
      // Each step is recorded individually as its own entry; this outer
      // entry carries only the step tool names, so a step's arguments are
      // not recorded twice (once raw, inside `steps`).
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const out: Record<string, unknown> = {
        stepCount: steps.length,
        tools: steps
          .slice(0, MAX_SUMMARY_ITEMS)
          .map((s) => (isRecord(s) && typeof s.tool === "string" ? truncateChars(s.tool, MAX_SUMMARY_STRING) : ""))
          .filter((name) => name !== ""),
      };
      if (typeof args.stopOnError === "boolean") out.stopOnError = args.stopOnError;
      return out;
    }
    default:
      return summarizeAllowed(tool, args);
  }
}

function summarizeAllowed(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const allowed = ALLOWED_FIELDS[tool];
  if (allowed === undefined) return {};
  const out: Record<string, unknown> = {};
  for (const field of allowed) {
    if (!(field in args) || args[field] === undefined) continue;
    const summarized = summarizeValue(field, args[field], 0);
    if (summarized !== undefined) out[field] = summarized;
  }
  return out;
}

/** The tools summarizeToolArgs handles with a dedicated switch case
 * instead of (or, for replay_request, in addition to) the allowlist. */
const SPECIAL_HANDLER_TOOLS = [
  "evaluate",
  "type",
  "fill",
  "fill_form",
  "set_cookies",
  "set_storage",
  "load_state",
  "add_request_rule",
  "replay_request",
  "set_dialog_handler",
  "upload",
  "run_steps",
  "select_option",
  "press_key",
  "wait_for_text",
  "emulate",
] as const;

/** Every tool name with an allowlist or a special handler — exported so a
 * test can pin that each registered tool has a summarizer decision. */
export function summarizableTools(): string[] {
  return [...new Set([...Object.keys(ALLOWED_FIELDS), ...SPECIAL_HANDLER_TOOLS])];
}
