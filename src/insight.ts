// Pure analysis behind the "insight" tools: API discovery from
// captured traffic, request export/replay shaping, the page audit, Core Web
// Vitals shaping, and snapshot diffing. No browser, config, or I/O
// dependencies — every function here is fed captured traffic / raw DOM or
// performance data by BrowserSession and is unit-tested in
// src/insight.test.ts. The audit and discovery paths never see a cookie
// VALUE: set-cookie headers are reduced to attribute metadata at capture
// time (see parseSetCookieHeader) and only that metadata reaches them.
// Request export and replay, by contrast, receive captured request
// headers — cookie values included when ALLOW_COOKIES is on — and apply
// their own gating and dropping (exportableHeaders, buildReplayHeaders).

import { truncateChars } from "./analysis";
import { isCredentialParamName, scrubCredentialAssignments } from "./redact";

/** Truncate with the module-wide char helper (caps below are in chars). */
function t(value: string, max: number): string {
  return truncateChars(value, max);
}

function headerValue(headers: Record<string, string> | undefined, lowerName: string): string | undefined {
  if (!headers) return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

// --- discover_api ------------------------------------------------------------

/** The slice of a traffic entry API discovery reads. `TrafficEntry` in
 * browser.ts satisfies this structurally. */
export interface DiscoverTrafficLike {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  mimeType?: string;
  status?: number;
  timingMs?: number;
  sizeBytes?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  postBodyTruncated?: boolean;
}

export interface DiscoveredQueryParam {
  name: string;
  exampleCount: number;
  sample: string;
}

/** A bounded structural sketch of a request body: value TYPES and keys
 * only, never values. `fields` is a record for JSON objects and a name
 * list for form-encoded bodies. */
export interface RequestBodyShape {
  type: string;
  fields?: Record<string, RequestBodyShape> | string[];
  items?: RequestBodyShape;
  of?: RequestBodyShape[];
}

export interface DiscoveredEndpoint {
  method: string;
  origin: string;
  pathTemplate: string;
  calls: number;
  statuses: Record<string, number>;
  queryParams: DiscoveredQueryParam[];
  requestContentTypes: string[];
  responseContentTypes: string[];
  requestBodyShape?: RequestBodyShape;
  /** Average measured response time in ms, or null when no call in the
   * group has a timing. */
  avgTimingMs: number | null;
  totalBytes: number;
  exampleIds: number[];
  graphqlOperations?: string[];
}

export interface DiscoveredApi {
  origins: string[];
  endpoints: DiscoveredEndpoint[];
  totalEndpoints: number;
  truncated: boolean;
}

const API_RESOURCE_TYPES = new Set(["xhr", "fetch", "eventsource", "websocket"]);

function looksJsonXmlOrGraphql(mimeType: string): boolean {
  return /json|xml|graphql/i.test(mimeType);
}

/** True when a traffic entry looks like a backend API call rather than a
 * static subresource: an xhr/fetch/eventsource/websocket request, or any
 * request whose RESPONSE is JSON/XML/GraphQL-like. With `includeStatic`
 * everything with a parseable URL counts. */
export function isApiLikeTraffic(entry: DiscoverTrafficLike, includeStatic: boolean): boolean {
  if (includeStatic) return true;
  if (API_RESOURCE_TYPES.has(entry.resourceType.toLowerCase())) return true;
  const responseType = entry.mimeType ?? headerValue(entry.responseHeaders, "content-type") ?? "";
  return looksJsonXmlOrGraphql(responseType);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDateParts(year: string, month: string, day: string): boolean {
  const m = Number(month);
  const d = Number(day);
  return /^(19|20)\d{2}$/.test(year) && m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

/** Classify one path segment: a placeholder for id/uuid/token/date-like
 * segments, the segment itself otherwise. The token rules are deliberately
 * conservative (length + digit/letter mixture) so ordinary words and slugs
 * survive: a 24-char mixed alphanumeric segment is far more likely an
 * opaque token than a word. */
function classifySegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    /* keep the raw segment */
  }
  if (UUID_RE.test(decoded)) return "{uuid}";
  if (/^\d{4}-\d{2}-\d{2}(?:$|[tT].*)/.test(decoded)) return "{date}";
  if (/^\d{4}-\d{2}$/.test(decoded)) return "{date}";
  if (/^\d{8}$/.test(decoded) && isDateParts(decoded.slice(0, 4), decoded.slice(4, 6), decoded.slice(6, 8))) {
    return "{date}";
  }
  if (/^\d+$/.test(decoded)) return "{id}";
  const isHex = /^[0-9a-f]+$/i.test(decoded);
  if (isHex && decoded.length >= 16 && /[a-f]/i.test(decoded) && (/\d/.test(decoded) || decoded.length >= 32)) {
    return "{token}";
  }
  if (
    decoded.length >= 20 &&
    /^[A-Za-z0-9+/_-]+={0,2}$/.test(decoded) &&
    /\d/.test(decoded) &&
    /[A-Za-z]/.test(decoded) &&
    ((/[A-Z]/.test(decoded) && /[a-z]/.test(decoded)) || /[_+/-]/.test(decoded) || decoded.length >= 28)
  ) {
    return "{token}";
  }
  if (decoded.length >= 24 && /^[A-Za-z0-9]+$/.test(decoded) && /\d/.test(decoded) && /[A-Za-z]/.test(decoded)) {
    return "{token}";
  }
  // Dotted segments: a JWT (header.payload.signature) or an
  // `<id>.<opaque-secret>` pair survives the single-token rules above
  // because every rule excludes '.'. When any dot-part is itself
  // token/uuid-like and every part is token-shaped, the whole segment
  // is an opaque credential-bearing token, not a filename.
  if (decoded.includes(".")) {
    const parts = decoded.split(".");
    if (
      parts.length >= 2 &&
      decoded.length >= 20 &&
      parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)) &&
      parts.some((part) => classifySegment(part) === "{token}" || classifySegment(part) === "{uuid}")
    ) {
      return "{token}";
    }
  }
  return segment;
}

/** Collapse id/uuid/token/date path segments into `{id}`/`{uuid}`/
 * `{token}`/`{date}` placeholders, so /users/17 and /users/42 become one
 * endpoint template. A YYYY/MM/DD triple collapses to a single `{date}`. */
export function templatePathname(pathname: string): string {
  const segments = pathname.split("/").filter((s) => s !== "");
  const parts: string[] = [];
  for (let i = 0; i < segments.length;) {
    if (
      i + 2 < segments.length &&
      isDateParts(segments[i], segments[i + 1], segments[i + 2]) &&
      /^\d{2}$/.test(segments[i + 1]) &&
      /^\d{2}$/.test(segments[i + 2])
    ) {
      parts.push("{date}");
      i += 3;
      continue;
    }
    parts.push(classifySegment(segments[i]));
    i++;
  }
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

const MAX_BODY_SHAPE_DEPTH = 4;
const MAX_BODY_SHAPE_KEYS = 50;

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value; // string | number | boolean | object
}

function shapeForJsonValue(value: unknown, depth: number): RequestBodyShape {
  if (Array.isArray(value)) {
    if (depth >= MAX_BODY_SHAPE_DEPTH || value.length === 0) return { type: "array" };
    let items = shapeForJsonValue(value[0], depth + 1);
    for (let i = 1; i < value.length; i++) {
      // Prune after each merge: a long array of disjoint-keyed objects
      // must not accumulate an unbounded union before the final prune.
      items = pruneBodyShape(mergeBodyShapes(items, shapeForJsonValue(value[i], depth + 1)), {
        remaining: MAX_BODY_SHAPE_KEYS,
      });
    }
    return { type: "array", items };
  }
  if (value !== null && typeof value === "object") {
    if (depth >= MAX_BODY_SHAPE_DEPTH) return { type: "object" };
    const fields: Record<string, RequestBodyShape> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const name = t(key, 100);
      const fieldShape = shapeForJsonValue((value as Record<string, unknown>)[key], depth + 1);
      // Own-property checks and defineProperty throughout the shape
      // builders: a JSON key like "constructor" or "__proto__" must be a
      // field, not the record's inherited member (or its prototype).
      const existing = Object.hasOwn(fields, name) ? fields[name] : undefined;
      Object.defineProperty(fields, name, {
        value: existing !== undefined ? mergeBodyShapes(existing, fieldShape) : fieldShape,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return { type: "object", fields };
  }
  return { type: jsonTypeOf(value) };
}

function shapeRank(shape: RequestBodyShape): number {
  if (shape.type === "object") return 0;
  if (shape.type === "array") return 1;
  if (shape.type === "form") return 2;
  return 3;
}

function mergeSameType(a: RequestBodyShape, b: RequestBodyShape): RequestBodyShape {
  if (a.type === "object") {
    const aFields = (a.fields ?? {}) as Record<string, RequestBodyShape>;
    const bFields = (b.fields ?? {}) as Record<string, RequestBodyShape>;
    const fields: Record<string, RequestBodyShape> = {};
    for (const key of [...Object.keys(aFields), ...Object.keys(bFields)]) {
      if (Object.hasOwn(fields, key)) continue;
      const inA = Object.hasOwn(aFields, key);
      const inB = Object.hasOwn(bFields, key);
      const merged =
        inA && inB
          ? mergeBodyShapes(aFields[key] as RequestBodyShape, bFields[key] as RequestBodyShape)
          : inA
            ? (aFields[key] as RequestBodyShape)
            : (bFields[key] as RequestBodyShape);
      Object.defineProperty(fields, key, { value: merged, enumerable: true, configurable: true, writable: true });
    }
    return { type: "object", fields };
  }
  if (a.type === "array") {
    const items =
      a.items !== undefined && b.items !== undefined ? mergeBodyShapes(a.items, b.items) : (a.items ?? b.items);
    return items !== undefined ? { type: "array", items } : { type: "array" };
  }
  if (a.type === "form") {
    const names = new Set([
      ...((a.fields as string[] | undefined) ?? []),
      ...((b.fields as string[] | undefined) ?? []),
    ]);
    return { type: "form", fields: [...names].sort().slice(0, MAX_BODY_SHAPE_KEYS) };
  }
  return { type: a.type };
}

/** Merge two body shapes structurally: same-type shapes merge recursively,
 * different types form a `{type: "union", of: [...]}` whose members are
 * themselves merged by type. */
export function mergeBodyShapes(a: RequestBodyShape, b: RequestBodyShape): RequestBodyShape {
  const members: RequestBodyShape[] = [
    ...(a.type === "union" ? (a.of ?? []) : [a]),
    ...(b.type === "union" ? (b.of ?? []) : [b]),
  ];
  const groups: RequestBodyShape[] = [];
  for (const member of members) {
    const index = groups.findIndex((g) => g.type === member.type);
    if (index === -1) groups.push(member);
    else groups[index] = mergeSameType(groups[index], member);
  }
  if (groups.length === 1) return groups[0];
  groups.sort((x, y) => shapeRank(x) - shapeRank(y) || (x.type < y.type ? -1 : x.type > y.type ? 1 : 0));
  return { type: "union", of: groups };
}

/** Enforce the global key budget (50 distinct keys, visited in sorted-key
 * order at every level) on a merged shape. Mutates the shape it is given,
 * which is always one this module just built. */
function pruneBodyShape(shape: RequestBodyShape, budget: { remaining: number }): RequestBodyShape {
  if (shape.type === "object" && shape.fields !== undefined && !Array.isArray(shape.fields)) {
    const fields: Record<string, RequestBodyShape> = {};
    for (const key of Object.keys(shape.fields).sort()) {
      if (budget.remaining <= 0) break;
      budget.remaining--;
      Object.defineProperty(fields, key, {
        value: pruneBodyShape(shape.fields[key] as RequestBodyShape, budget),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    shape.fields = fields;
  } else if (shape.type === "form" && Array.isArray(shape.fields)) {
    // Form field names count against the same global budget as object
    // keys: a union of a 50-key object and a 50-field form shows at most
    // 50 names in total, not 50 each.
    const taken = [...new Set(shape.fields)].sort().slice(0, Math.max(0, budget.remaining));
    budget.remaining -= taken.length;
    shape.fields = taken;
  } else if (shape.type === "array" && shape.items !== undefined) {
    shape.items = pruneBodyShape(shape.items, budget);
  } else if (shape.type === "union" && shape.of !== undefined) {
    shape.of = shape.of.map((member) => pruneBodyShape(member, budget));
  }
  return shape;
}

/** The structural sketch of one captured request body: JSON bodies by
 * parsed shape, form-encoded bodies by field name. Values never enter the
 * sketch. Undefined for anything else (or unparseable JSON). */
export function bodyShapeForPostData(postData: string, contentType: string): RequestBodyShape | undefined {
  const type = contentType.toLowerCase();
  if (type.includes("application/x-www-form-urlencoded")) {
    const names = [...new Set([...new URLSearchParams(postData).keys()].map((k) => t(k, 100)))].sort();
    return { type: "form", fields: names.slice(0, MAX_BODY_SHAPE_KEYS) };
  }
  const trimmed = postData.trim();
  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (!looksJson && !/json|graphql/i.test(type)) return undefined;
  try {
    return shapeForJsonValue(JSON.parse(postData) as unknown, 0);
  } catch {
    return undefined;
  }
}

const GRAPHQL_OP_RE = /\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/g;

/** GraphQL operation names seen in one request: the JSON envelope's
 * `operationName` and the operation named in its `query` text, a raw
 * GraphQL body, or the `operationName`/`query` URL parameters of a GET. */
const MAX_GRAPHQL_OPERATIONS_PER_ENTRY = 100;
const MAX_GRAPHQL_OPERATIONS_PER_ENDPOINT = 100;
/** Distinct query-parameter names retained per endpoint while accumulating:
 * the return slice is 50, so 200 loses nothing material, but an unbounded
 * Map lets one endpoint template accumulate ~400k entries (and a sort to
 * match) from a param-flooding page in a single synchronous call. */
const MAX_QUERY_PARAMS_PER_ENDPOINT = 200;

export function extractGraphqlOperations(entry: DiscoverTrafficLike): string[] {
  const found = new Set<string>();
  const add = (name: unknown): void => {
    if (typeof name !== "string" || name === "" || found.size >= MAX_GRAPHQL_OPERATIONS_PER_ENTRY) return;
    found.add(t(name, 100));
  };
  const fromQueryText = (text: string): void => {
    for (const match of text.matchAll(GRAPHQL_OP_RE)) add(match[1]);
  };
  if (entry.postData !== undefined) {
    try {
      const parsed = JSON.parse(entry.postData) as unknown;
      // A batched GraphQL request is a JSON array of envelopes: apply the
      // envelope extraction to each element instead of treating the array
      // itself as one (operation-less) record.
      const records = Array.isArray(parsed) ? parsed : [parsed];
      for (const record of records) {
        if (record === null || typeof record !== "object" || Array.isArray(record)) continue;
        const envelope = record as Record<string, unknown>;
        add(envelope.operationName);
        if (typeof envelope.query === "string") fromQueryText(envelope.query);
      }
    } catch {
      fromQueryText(entry.postData);
    }
  }
  try {
    const url = new URL(entry.url);
    add(url.searchParams.get("operationName"));
    const query = url.searchParams.get("query");
    if (query) fromQueryText(query);
  } catch {
    /* unparseable URL: no URL-side operations */
  }
  return [...found];
}

interface EndpointAccumulator {
  method: string;
  origin: string;
  pathTemplate: string;
  calls: number;
  statuses: Map<string, number>;
  queryParams: Map<string, { name: string; exampleCount: number; sample: string }>;
  requestContentTypes: Set<string>;
  responseContentTypes: Set<string>;
  bodyShape: RequestBodyShape | undefined;
  timingSum: number;
  timingCount: number;
  totalBytes: number;
  exampleIds: number[];
  graphqlOperations: Set<string>;
}

/** Scrub a query-param sample value: credential assignments nested INSIDE
 * the value (`next=/reset?code=SECRET`, a redirect target carrying its own
 * `?access_token=…`) are credentials too, even though the outer param name
 * (`next`, `redirect`) is not. Absolute URLs go through the log redactor;
 * the assignment scrub then covers relative fragments. */
function scrubQuerySample(rawValue: string): string {
  // scrubCredentialAssignments redacts absolute URLs inside the value,
  // then credential assignments at any nesting depth (`;` and `?` both
  // separate assignments, and neither is swallowed into a preceding
  // benign assignment's value).
  return scrubCredentialAssignments(rawValue);
}

function normalizedContentType(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? t(value.trim().toLowerCase(), 100) : undefined;
}

/**
 * Reverse-engineer API endpoints from captured traffic: group calls by
 * method + origin + templated path, merge their shapes/samples, and sort
 * by call count (ties broken by method/origin/path so the output is
 * deterministic). Query-param samples are truncated to 100 chars, and a
 * param whose name looks like a credential (the log-redaction pattern in
 * redact.ts) has its sample replaced outright. `totalEndpoints` counts
 * every group found; `endpoints` is capped at `limit`.
 */
export function discoverApiFromTraffic(
  entries: DiscoverTrafficLike[],
  opts: { urlContains?: string; includeStatic?: boolean; limit?: number }
): DiscoveredApi {
  const includeStatic = opts.includeStatic ?? false;
  const groups = new Map<string, EndpointAccumulator>();
  for (const entry of entries) {
    if (opts.urlContains !== undefined && !entry.url.includes(opts.urlContains)) continue;
    if (!isApiLikeTraffic(entry, includeStatic)) continue;
    let url: URL;
    try {
      url = new URL(entry.url);
    } catch {
      continue; // a truncated/unparseable URL has no reliable endpoint parts
    }
    // Group by the FULL method/origin/template, truncating only when the
    // endpoint is rendered below: keying on the 100-char truncation would
    // merge distinct long paths that share a 100-char prefix.
    const method = entry.method.toUpperCase();
    const origin = url.origin;
    const pathTemplate = templatePathname(url.pathname);
    const key = `${method}\0${origin}\0${pathTemplate}`;
    let acc = groups.get(key);
    if (!acc) {
      acc = {
        method,
        origin,
        pathTemplate,
        calls: 0,
        statuses: new Map(),
        queryParams: new Map(),
        requestContentTypes: new Set(),
        responseContentTypes: new Set(),
        bodyShape: undefined,
        timingSum: 0,
        timingCount: 0,
        totalBytes: 0,
        exampleIds: [],
        graphqlOperations: new Set(),
      };
      groups.set(key, acc);
    }
    acc.calls++;
    if (entry.status !== undefined && Number.isFinite(entry.status)) {
      const code = String(entry.status);
      acc.statuses.set(code, (acc.statuses.get(code) ?? 0) + 1);
    }
    for (const [rawName, rawValue] of url.searchParams.entries()) {
      const name = t(rawName, 100);
      const existing = acc.queryParams.get(name);
      if (existing) {
        existing.exampleCount++;
      } else if (acc.queryParams.size < MAX_QUERY_PARAMS_PER_ENDPOINT) {
        acc.queryParams.set(name, {
          name,
          exampleCount: 1,
          sample: isCredentialParamName(rawName) ? "[REDACTED]" : t(scrubQuerySample(rawValue), 100),
        });
      }
    }
    const requestType = normalizedContentType(headerValue(entry.requestHeaders, "content-type"));
    if (requestType) acc.requestContentTypes.add(requestType);
    const responseType = normalizedContentType(entry.mimeType ?? headerValue(entry.responseHeaders, "content-type"));
    if (responseType) acc.responseContentTypes.add(responseType);
    if (entry.postData !== undefined && entry.postData !== "") {
      const shape = bodyShapeForPostData(entry.postData, headerValue(entry.requestHeaders, "content-type") ?? "");
      if (shape !== undefined) {
        acc.bodyShape =
          acc.bodyShape === undefined
            ? shape
            : pruneBodyShape(mergeBodyShapes(acc.bodyShape, shape), { remaining: MAX_BODY_SHAPE_KEYS });
      }
    }
    for (const op of extractGraphqlOperations(entry)) {
      if (acc.graphqlOperations.size >= MAX_GRAPHQL_OPERATIONS_PER_ENDPOINT) break;
      acc.graphqlOperations.add(op);
    }
    if (entry.timingMs !== undefined && Number.isFinite(entry.timingMs)) {
      acc.timingSum += entry.timingMs;
      acc.timingCount++;
    }
    if (entry.sizeBytes !== undefined && Number.isFinite(entry.sizeBytes)) {
      acc.totalBytes += Math.max(0, entry.sizeBytes);
    }
    if (acc.exampleIds.length < 3) acc.exampleIds.push(entry.id);
  }

  const sorted = [...groups.values()].sort(
    (a, b) =>
      b.calls - a.calls ||
      (a.method < b.method ? -1 : a.method > b.method ? 1 : 0) ||
      (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0) ||
      (a.pathTemplate < b.pathTemplate ? -1 : a.pathTemplate > b.pathTemplate ? 1 : 0)
  );
  const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50) || 50));
  const endpoints: DiscoveredEndpoint[] = sorted.slice(0, limit).map((acc) => {
    const statuses: Record<string, number> = {};
    for (const code of [...acc.statuses.keys()].sort((x, y) => Number(x) - Number(y))) {
      statuses[code] = acc.statuses.get(code) as number;
    }
    const endpoint: DiscoveredEndpoint = {
      method: t(acc.method, 20),
      origin: t(acc.origin, 100),
      pathTemplate: t(acc.pathTemplate, 100),
      calls: acc.calls,
      statuses,
      queryParams: [...acc.queryParams.values()]
        .sort((a, b) => b.exampleCount - a.exampleCount || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .slice(0, 50),
      requestContentTypes: [...acc.requestContentTypes].sort().slice(0, 20),
      responseContentTypes: [...acc.responseContentTypes].sort().slice(0, 20),
      avgTimingMs: acc.timingCount > 0 ? Math.round(acc.timingSum / acc.timingCount) : null,
      totalBytes: acc.totalBytes,
      exampleIds: acc.exampleIds,
    };
    if (acc.bodyShape !== undefined) {
      endpoint.requestBodyShape = pruneBodyShape(acc.bodyShape, { remaining: MAX_BODY_SHAPE_KEYS });
    }
    if (acc.graphqlOperations.size > 0) endpoint.graphqlOperations = [...acc.graphqlOperations];
    return endpoint;
  });
  return {
    origins: [...new Set(sorted.map((acc) => t(acc.origin, 100)))].sort(),
    endpoints,
    totalEndpoints: sorted.length,
    truncated: sorted.length > endpoints.length,
  };
}

// --- export_request ----------------------------------------------------------

/** The slice of a traffic entry `export_request` reads. */
export interface ExportableRequest {
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  postBodyTruncated?: boolean;
  /** True when `url` was cut at capture (truncation marker included):
   * rendered as a placeholder with a warning, never as the target. */
  urlTruncated?: boolean;
}

export type RequestExportFormat = "curl" | "fetch" | "httpie";

// Pseudo-headers and hop-by-hop/browser-managed headers never belong in an
// exported command: the client tool decides them from the URL/method.
const EXPORT_DROPPED_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "set-cookie",
  "accept-encoding",
]);

/** Single-quote a value for a POSIX shell, escaping embedded single quotes
 * the standard `'\''` way (close quote, escaped quote, reopen quote). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function exportableHeaders(
  entry: ExportableRequest,
  allowCookies: boolean
): { headers: [string, string][]; scrubbedCookie: boolean } {
  const headers: [string, string][] = [];
  let scrubbedCookie = false;
  for (const [name, rawValue] of Object.entries(entry.requestHeaders)) {
    const lower = name.toLowerCase();
    if (lower === "cookie" || lower === "set-cookie") {
      // Cookie values follow the capture gate: with ALLOW_COOKIES off the
      // log holds only a redaction marker, and that (or anything else that
      // reached this function with the gate off) never enters a command.
      if (!allowCookies) scrubbedCookie = true;
      if (lower === "set-cookie") continue;
      if (!allowCookies) continue;
    }
    if (name.startsWith(":")) continue; // HTTP/2 pseudo-headers
    if (EXPORT_DROPPED_HEADERS.has(lower)) continue;
    // `via` and every `proxy-*` header are hop-by-hop/proxy-managed: the
    // documented drop is by family, not only the three enumerated names.
    if (lower === "via" || lower.startsWith("proxy-")) continue;
    // A header value cannot legitimately contain CR/LF; flatten any that
    // somehow got captured so the command stays one header per line.
    headers.push([name, rawValue.replace(/[\r\n]+/g, " ")]);
  }
  return { headers, scrubbedCookie };
}

/**
 * Render one captured request as a ready-to-run curl/fetch/httpie snippet.
 * Shell quoting is single-quote based throughout. The body is included
 * only when it was captured untruncated; a truncated body or URL and a
 * scrubbed cookie header are called out in leading comments instead. With
 * `allowCookies` off (the default), cookie headers are dropped even if a
 * caller hands this a raw entry that still has a real value.
 */
export function formatRequestExport(
  entry: ExportableRequest,
  format: RequestExportFormat,
  opts: { allowCookies?: boolean } = {}
): string {
  const allowCookies = opts.allowCookies ?? false;
  const { headers, scrubbedCookie } = exportableHeaders(entry, allowCookies);
  const commentPrefix = format === "fetch" ? "//" : "#";
  const warnings: string[] = [];
  const urlTruncated = entry.urlTruncated === true;
  const displayUrl = urlTruncated ? "https://example.com/<url-truncated>" : entry.url;
  if (urlTruncated) {
    warnings.push(
      "WARNING: the captured URL was truncated (MAX_URL_BYTES) and is replaced by a placeholder below — " +
        "running this will NOT target the original URL"
    );
  }
  const bodyTruncated = entry.postBodyTruncated === true && entry.postData !== undefined;
  if (bodyTruncated) {
    warnings.push(
      "WARNING: the captured request body was truncated (MAX_POST_BODY_BYTES) and is omitted below — " +
        "running this will NOT send the original body"
    );
  }
  if (scrubbedCookie) {
    warnings.push("Cookie header omitted: cookie values are scrubbed from captured traffic unless ALLOW_COOKIES is on");
  }
  const body = !bodyTruncated && entry.postData !== undefined ? entry.postData : undefined;
  const lines = warnings.map((w) => `${commentPrefix} ${w}`);
  if (format === "curl") {
    const parts = [`curl -X ${shellQuote(entry.method)} ${shellQuote(displayUrl)}`];
    for (const [name, value] of headers) parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
    if (body !== undefined) parts.push(`--data-raw ${shellQuote(body)}`);
    lines.push(parts.join(" \\\n  "));
  } else if (format === "fetch") {
    // fetch() throws TypeError for GET/HEAD with a body before anything is
    // sent, so a captured body on such a request cannot be represented in
    // this format (curl/httpie above can): warn and omit rather than emit
    // a snippet that cannot run.
    const upperMethod = entry.method.toUpperCase();
    const fetchBody = upperMethod === "GET" || upperMethod === "HEAD" ? undefined : body;
    if (body !== undefined && fetchBody === undefined) {
      lines.push(
        `${commentPrefix} WARNING: the captured request has a body, but fetch() cannot send one with ${upperMethod} — the body is omitted below`
      );
    }
    lines.push(`await fetch(${JSON.stringify(displayUrl)}, {`);
    lines.push(`  method: ${JSON.stringify(entry.method)},`);
    if (headers.length > 0) {
      lines.push(`  headers: {`);
      headers.forEach(([name, value], i) => {
        lines.push(`    ${JSON.stringify(name)}: ${JSON.stringify(value)}${i < headers.length - 1 ? "," : ""}`);
      });
      lines.push(`  },`);
    }
    if (fetchBody !== undefined) lines.push(`  body: ${JSON.stringify(fetchBody)},`);
    lines.push(`});`);
  } else {
    const parts = ["http"];
    if (body !== undefined) parts.push(`--raw=${shellQuote(body)}`);
    // The method is page-controlled (any HTTP token, `|`/backtick/`$`
    // included): it is quoted like every other httpie argument, or a
    // snippet like `http x|id 'https://…'` executes when pasted.
    parts.push(shellQuote(entry.method), shellQuote(displayUrl));
    for (const [name, value] of headers) parts.push(shellQuote(`${name}:${value}`));
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

// --- replay_request header shaping -------------------------------------------

// Headers a page-context fetch() sets or forbids itself: sending any of
// these through fetch is silently ignored by the browser, so they are
// dropped here rather than pretending they were replayed. `cookie` is one
// of them — the page's own cookies are sent by the browser's normal rules.
const REPLAY_DROPPED_HEADERS = new Set([
  ...EXPORT_DROPPED_HEADERS,
  "cookie",
  "origin",
  "referer",
  "user-agent",
  "accept-charset",
  "date",
]);

/** Whether a header is dropped before a replay sends it: the named set
 * above plus the fetch-forbidden families a page-context fetch() sets or
 * forbids itself — `via`, every `sec-*` client hint, and every `proxy-*`
 * hop-by-hop header. Applies to captured headers and overrides alike. */
function isReplayDroppedHeader(lower: string): boolean {
  return REPLAY_DROPPED_HEADERS.has(lower) || lower === "via" || lower.startsWith("sec-") || lower.startsWith("proxy-");
}

/**
 * The headers a replay will actually send: the captured headers minus the
 * pseudo/hop-by-hop/browser-managed ones `fetch()` controls, minus any
 * `removeHeaders` (case-insensitive), plus the caller's overrides (which
 * replace any same-named captured header regardless of case).
 */
export function buildReplayHeaders(
  captured: Record<string, string>,
  overrides?: Record<string, string>,
  removeHeaders?: string[]
): Record<string, string> {
  const out: Record<string, string> = {};
  // Lowercase-name index, built once: dropByLower is a map lookup, not a
  // rescan+relowercase of every key per removal (the cross-origin replay
  // path pushes every captured credential-like header name as a removal).
  const byLower = new Map<string, Set<string>>();
  // defineProperty, not assignment: a header literally named `__proto__`
  // must be stored as data, not hit the inherited setter and vanish.
  const setHeader = (name: string, value: string): void => {
    Object.defineProperty(out, name, { value, enumerable: true, configurable: true, writable: true });
    const lower = name.toLowerCase();
    let names = byLower.get(lower);
    if (names === undefined) {
      names = new Set();
      byLower.set(lower, names);
    }
    names.add(name);
  };
  for (const [name, rawValue] of Object.entries(captured)) {
    const lower = name.toLowerCase();
    if (name.startsWith(":")) continue;
    if (isReplayDroppedHeader(lower)) continue;
    if (lower.startsWith("access-control-request-")) continue;
    setHeader(name, rawValue.replace(/[\r\n]+/g, " "));
  }
  const dropByLower = (target: string): void => {
    const lower = target.toLowerCase();
    const names = byLower.get(lower);
    if (names === undefined) return;
    for (const name of names) delete out[name];
    byLower.delete(lower);
  };
  for (const name of removeHeaders ?? []) dropByLower(name);
  for (const [name, value] of Object.entries(overrides ?? {})) {
    // Overrides obey the same dropped-header rules as captured headers:
    // pseudo/hop-by-hop/browser-managed names (Origin, User-Agent,
    // Content-Length, Cookie, access-control-request-*, …) are dropped,
    // not re-added — fetch() would ignore or forbid them anyway, and the
    // documentation promises they never reach the wire from here.
    const lower = name.toLowerCase();
    if (name.startsWith(":")) continue;
    if (isReplayDroppedHeader(lower)) continue;
    if (lower.startsWith("access-control-request-")) continue;
    dropByLower(name);
    setHeader(name, value.replace(/[\r\n]+/g, " "));
  }
  return out;
}

// --- set-cookie metadata (audit_page) ----------------------------------------

/** Attribute metadata of one cookie, parsed from a Set-Cookie header at
 * capture time. The cookie VALUE is never part of this shape. */
export interface CookieMeta {
  name: string;
  domain?: string;
  path?: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string | null;
}

function normalizeSameSite(value: string): string {
  const lower = value.trim().toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none") return "None";
  return t(value.trim(), 32);
}

/** Parse one Set-Cookie header value into its name and attributes. The
 * value itself is discarded unread beyond finding the name. */
export function parseSetCookieHeader(value: string): CookieMeta | null {
  const parts = value.split(";");
  const first = (parts[0] ?? "").trim();
  if (first === "") return null;
  const eq = first.indexOf("=");
  // No `=`: not a name-value pair (browsers ignore such a header). Treating
  // the bare token as a cookie NAME would leak a credential-shaped value
  // (e.g. a JWT-looking token) into the audit's cookie list/evidence —
  // the one surface where the set-cookie value would otherwise never
  // appear. Reject it.
  if (eq === -1) return null;
  const name = t(first.slice(0, eq).trim(), 100);
  if (name === "") return null;
  const meta: CookieMeta = { name, secure: false, httpOnly: false, sameSite: null };
  for (const part of parts.slice(1)) {
    const attrEq = part.indexOf("=");
    const key = (attrEq === -1 ? part : part.slice(0, attrEq)).trim().toLowerCase();
    const attrValue = attrEq === -1 ? "" : part.slice(attrEq + 1).trim();
    if (key === "secure") meta.secure = true;
    else if (key === "httponly") meta.httpOnly = true;
    else if (key === "samesite" && attrValue !== "") meta.sameSite = normalizeSameSite(attrValue);
    else if (key === "domain" && attrValue !== "") meta.domain = t(attrValue, 253);
    else if (key === "path" && attrValue !== "") meta.path = t(attrValue, 1024);
  }
  return meta;
}

/** Split a combined Set-Cookie header value (several cookies joined by
 * commas, as Playwright's allHeaders() reports them on some stacks) into
 * one string per cookie. A comma only separates cookies when what follows
 * looks like `name=` before any `;` — the comma inside an
 * `Expires=Wed, 21 Oct ...` date never qualifies, because the token after
 * it is followed by a space, not `=`. */
export function splitSetCookieHeader(value: string): string[] {
  const out: string[] = [];
  let start = 0;
  // Index scan only: at each comma, look ahead over whitespace and a
  // cookie-name token WITHOUT slicing the remainder (a per-comma slice +
  // indexOf-to-end is O(n²) on a value of thousands of commas). The
  // lookahead stops at the first `=`, `;`, comma or other character, so
  // each segment is scanned at most once across all commas.
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== ",") continue;
    let j = i + 1;
    while (j < value.length && (value[j] === " " || value[j] === "\t")) j++;
    const tokenStart = j;
    while (j < value.length && /[!#$%&'*+\-.^_`|~0-9A-Za-z]/.test(value[j] as string)) j++;
    // A split needs `name=` right after the comma (an Expires date's
    // comma is followed by a day name and a space, never `=` before any
    // `;`, and a `;` first means the `=` belongs to a later attribute).
    if (j === tokenStart || value[j] !== "=") continue;
    out.push(value.slice(start, i).trim());
    start = i + 1;
  }
  out.push(value.slice(start).trim());
  return out.filter((s) => s !== "");
}

// --- audit_page ----------------------------------------------------------------

export interface AuditTrafficLike extends DiscoverTrafficLike {
  setCookies?: CookieMeta[];
}

export interface AuditDomForm {
  action: string;
  method: string;
  hasPasswordField: boolean;
}

export interface AuditDomSubresource {
  url: string;
  kind: string;
  integrity?: string | null;
}

export interface AuditDom {
  forms: AuditDomForm[];
  subresources: AuditDomSubresource[];
}

export interface AuditFinding {
  id: string;
  severity: "high" | "medium" | "low" | "info";
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
}

export interface AuditThirdParty {
  domain: string;
  requests: number;
  types: string[];
  bytes: number;
}

export interface AuditCookie {
  name: string;
  domain?: string;
  path?: string;
  flags: { secure: boolean; httpOnly: boolean; sameSite: string | null };
  issues: string[];
}

export interface AuditForm {
  action: string;
  method: string;
  insecure: boolean;
  hasPasswordField: boolean;
}

export interface AuditMixedContent {
  url: string;
  kind: string;
  source: "traffic" | "dom";
}

export interface PageAudit {
  url: string;
  score: number;
  findings: AuditFinding[];
  headers: { present: Record<string, string>; missing: string[] };
  thirdParties: AuditThirdParty[];
  cookies: AuditCookie[];
  mixedContent: AuditMixedContent[];
  forms: AuditForm[];
}

const MONITORED_HEADERS = [
  "content-security-policy",
  "strict-transport-security",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
];

const SEVERITY_RANK: Record<AuditFinding["severity"], number> = { high: 0, medium: 1, low: 2, info: 3 };
const SEVERITY_DEDUCTION: Record<AuditFinding["severity"], number> = { high: 15, medium: 8, low: 3, info: 0 };
/** Bounds on audit_page's cookie work: capture retains every Set-Cookie per
 * traffic entry, so a page setting hundreds of cookies per response could
 * otherwise make one audit call materialize ~200k cookies and ~600k
 * finding objects in a single synchronous burst. Distinct cookies past the
 * retention cap, and cookie findings past the generation cap, still deduct
 * from the score arithmetically — only their objects are not materialized. */
const MAX_AUDIT_COOKIES = 2000;
const MAX_AUDIT_COOKIE_FINDINGS = 500;

/** Normalize a hostname for comparisons: lower-cased, trailing dot and
 * IPv6 brackets removed. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return h.replace(/\.$/, "");
}

function isIpLiteralHost(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** The registrable-looking suffix used here: the last two labels of a
 * hostname (no public-suffix list is available, so e.g. example.co.uk and
 * other.co.uk count as the same party — see docs/tools.md). IP literals
 * compare as whole hosts instead of by their last two octets. */
export function registrableSuffix(host: string): string {
  const h = normalizeHost(host);
  if (isIpLiteralHost(h)) return h;
  const labels = h.split(".").filter(Boolean);
  return labels.length <= 2 ? h : labels.slice(-2).join(".");
}

/** True when `host` is a third party relative to `pageHost`: a different
 * host that does not share the last two labels (see registrableSuffix). */
export function isThirdPartyHost(host: string, pageHost: string): boolean {
  const h = normalizeHost(host);
  const p = normalizeHost(pageHost);
  if (h === "" || p === "") return false;
  if (h === p) return false;
  return registrableSuffix(h) !== registrableSuffix(p);
}

/** Parse a CSP header value into its separate policies. Within one
 * policy the FIRST occurrence of a directive wins (browsers ignore later
 * duplicates: `script-src 'self'; script-src 'unsafe-inline'` blocks
 * inline script). Duplicate header fields arrive comma-joined via
 * Playwright's allHeaders() ("default-src 'self', frame-ancestors
 * 'none'"): a token ending in "," followed by a bare directive-name token
 * starts a new POLICY (the comma is stripped from the token it trails),
 * and policies are enforced by intersection — a token is effective only
 * where every policy that governs it allows it. */
function parseCspPolicies(value: string): Map<string, string[]>[] {
  const policies: Map<string, string[]>[] = [new Map()];
  const DIRECTIVE_NAME = /^[a-z][a-z0-9-]*$/i;
  for (const part of value.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    // undefined: no directive started in this `;`-part yet; null: a
    // duplicate directive whose tokens are ignored (first occurrence won).
    let currentName: string | null | undefined;
    let previousEndedWithComma = false;
    for (const rawToken of tokens) {
      const token = rawToken.endsWith(",") ? rawToken.slice(0, -1) : rawToken;
      const startsDirective =
        currentName === undefined || (previousEndedWithComma && DIRECTIVE_NAME.test(token) && token !== "");
      if (startsDirective) {
        // A comma-boundary directive after the first in a part is the
        // next comma-joined header field: a separate policy.
        if (previousEndedWithComma && currentName !== undefined) policies.push(new Map());
        const name = token.toLowerCase();
        const policy = policies[policies.length - 1] as Map<string, string[]>;
        if (policy.has(name)) {
          currentName = null;
        } else {
          policy.set(name, []);
          currentName = name;
        }
      } else if (token !== "" && currentName !== undefined && currentName !== null) {
        (policies[policies.length - 1] as Map<string, string[]>).get(currentName)?.push(token);
      }
      previousEndedWithComma = rawToken.endsWith(",");
    }
  }
  return policies;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Audit one loaded page from its captured traffic plus its DOM. Every
 * check states only what was observed (a header present/absent, a cookie
 * attribute, a URL scheme); nothing infers what a server might do. The
 * score starts at 100 and deducts 15/8/3/0 per high/medium/low/info
 * finding (floored at 0, computed over every finding before the list is
 * capped at 100).
 */
export function auditPage(input: {
  url: string;
  traffic: AuditTrafficLike[];
  dom: AuditDom;
  documentHeaders?: Record<string, string> | null;
}): PageAudit {
  const pageUrl = input.url;
  const parsedPage: URL | null = (() => {
    try {
      return new URL(pageUrl);
    } catch {
      return null;
    }
  })();
  const pageProtocol = parsedPage?.protocol ?? "";
  const pageHost = parsedPage ? normalizeHost(parsedPage.hostname) : "";

  // Document headers, keyed lower-case; a header counts as present only
  // when its value is non-empty after trimming.
  const docHeaders = new Map<string, string>();
  for (const [name, value] of Object.entries(input.documentHeaders ?? {})) {
    const lower = name.toLowerCase();
    if (!docHeaders.has(lower) && value.trim() !== "") docHeaders.set(lower, value);
  }
  // `documentHeaders: null` means NO document response was observed (the
  // browser caller passes it when there is no captured main document) —
  // unknown, not "captured with no headers". Missing-header findings are
  // only stated for a captured (possibly empty) header set; auditing a
  // fresh about:blank tab must not report headers a response never lacked.
  const headersKnown = input.documentHeaders !== undefined && input.documentHeaders !== null;
  const present: Record<string, string> = {};
  for (const name of MONITORED_HEADERS) {
    const value = docHeaders.get(name);
    if (value !== undefined) present[name] = t(value, 500);
  }
  const missing = headersKnown ? MONITORED_HEADERS.filter((name) => !docHeaders.has(name)) : [];

  const findings: AuditFinding[] = [];
  const add = (
    id: string,
    severity: AuditFinding["severity"],
    title: string,
    detail: string,
    evidence: Record<string, unknown>
  ): void => {
    findings.push({ id, severity, title, detail, evidence });
  };

  if (pageProtocol === "http:") {
    add(
      "insecure-document",
      "high",
      "Document served over HTTP",
      "The page itself was loaded over an unencrypted HTTP connection.",
      { url: t(pageUrl, 500) }
    );
  }

  // Content-Security-Policy.
  const cspValue = docHeaders.get("content-security-policy");
  const cspPolicies = cspValue !== undefined ? parseCspPolicies(cspValue) : [];
  if (cspValue === undefined) {
    if (headersKnown) {
      add(
        "csp-missing",
        "medium",
        "Content-Security-Policy header is missing",
        "The document response carried no Content-Security-Policy header.",
        {}
      );
    }
  } else {
    // Truncated evidence computed ONCE: a tens-of-KB header with
    // thousands of wildcard directives must not re-scan the whole value
    // (t()) per finding.
    const cspEvidence = t(cspValue, 500);
    // CSP keywords are ASCII case-insensitive (`'UNSAFE-INLINE'` allows
    // inline script just as `'unsafe-inline'` does), so compare lowered.
    // Policies intersect: a keyword is effective only where EVERY policy
    // allows it (a policy whose fallback chain names no directive does
    // not restrict it, so it allows). At least one policy must govern
    // the chain for the keyword to be reported at all.
    const chainAllows = (
      chain: readonly string[],
      keyword: string
    ): { allowed: boolean; directive: string | undefined } => {
      let directive: string | undefined;
      let governs = false;
      for (const policy of cspPolicies) {
        const effectiveName = chain.find((d) => policy.has(d));
        if (effectiveName === undefined) continue;
        governs = true;
        directive ??= effectiveName;
        const tokens = (policy.get(effectiveName) ?? []).map((token) => token.toLowerCase());
        if (!tokens.includes(keyword)) return { allowed: false, directive };
      }
      return { allowed: governs, directive };
    };
    // Inline script is governed by script-src-elem (script elements) and
    // script-src-attr (event-handler attributes), each falling back to
    // script-src then default-src — checking only script-src/default-src
    // misses `script-src-elem 'unsafe-inline'` under a strict script-src.
    const scriptElem = chainAllows(["script-src-elem", "script-src", "default-src"], "'unsafe-inline'");
    const scriptAttr = chainAllows(["script-src-attr", "script-src", "default-src"], "'unsafe-inline'");
    const inlineScriptDirective = scriptElem.allowed
      ? scriptElem.directive
      : scriptAttr.allowed
        ? scriptAttr.directive
        : undefined;
    if (inlineScriptDirective !== undefined) {
      add(
        "csp-unsafe-inline",
        "medium",
        "CSP allows inline scripts",
        `The effective script policy (${inlineScriptDirective}) contains 'unsafe-inline'.`,
        { directive: inlineScriptDirective, value: cspEvidence }
      );
    }
    const evalCheck = chainAllows(["script-src", "default-src"], "'unsafe-eval'");
    if (evalCheck.allowed && evalCheck.directive !== undefined) {
      add(
        "csp-unsafe-eval",
        "medium",
        "CSP allows eval",
        `The effective script policy (${evalCheck.directive}) contains 'unsafe-eval'.`,
        { directive: evalCheck.directive, value: cspEvidence }
      );
    }
    const styleElem = chainAllows(["style-src-elem", "style-src", "default-src"], "'unsafe-inline'");
    const styleAttr = chainAllows(["style-src-attr", "style-src", "default-src"], "'unsafe-inline'");
    const inlineStyleDirective = styleElem.allowed
      ? styleElem.directive
      : styleAttr.allowed
        ? styleAttr.directive
        : undefined;
    if (inlineStyleDirective !== undefined) {
      add(
        "csp-unsafe-inline-style",
        "low",
        "CSP allows inline styles",
        `The effective style policy (${inlineStyleDirective}) contains 'unsafe-inline'.`,
        { directive: inlineStyleDirective, value: cspEvidence }
      );
    }
    // Every parsed directive is scanned for a bare `*`, not only the
    // fetch directives: a `frame-ancestors *` or `child-src *` wildcard is
    // exactly the kind of finding this check exists for. Under policy
    // intersection a wildcard is effective only where every policy that
    // names the directive carries it.
    // One pass tallies, per directive, how many policies define it and how
    // many of those carry `*`: re-filtering every policy per directive was
    // quadratic on a comma-joined header with thousands of policies.
    const wildcardCounts = new Map<string, { defining: number; wildcard: number }>();
    for (const policy of cspPolicies) {
      for (const [name, tokens] of policy) {
        const counts = wildcardCounts.get(name) ?? { defining: 0, wildcard: 0 };
        counts.defining++;
        if (tokens.includes("*")) counts.wildcard++;
        wildcardCounts.set(name, counts);
      }
    }
    for (const directive of [...wildcardCounts.keys()].sort()) {
      const counts = wildcardCounts.get(directive) as { defining: number; wildcard: number };
      if (counts.wildcard === counts.defining) {
        add(
          "csp-wildcard-source",
          "low",
          "CSP uses a wildcard source",
          `The ${directive} directive contains the wildcard source *.`,
          { directive, value: cspEvidence }
        );
      }
    }
  }

  // Strict-Transport-Security: only meaningful (and only checked for
  // absence) over HTTPS; over HTTP a browser ignores the header entirely.
  const hstsValue = docHeaders.get("strict-transport-security");
  if (hstsValue === undefined) {
    if (headersKnown && pageProtocol === "https:") {
      add(
        "hsts-missing",
        "medium",
        "Strict-Transport-Security header is missing",
        "The HTTPS document response carried no Strict-Transport-Security header.",
        {}
      );
    }
  } else {
    const match = /(?:^|;)\s*max-age\s*=\s*"?(\d+)"?/i.exec(hstsValue);
    if (!match) {
      add(
        "hsts-max-age-invalid",
        "low",
        "Strict-Transport-Security has no valid max-age",
        "The Strict-Transport-Security header carries no parseable max-age.",
        { value: t(hstsValue, 500) }
      );
    } else if (Number(match[1]) < 31536000) {
      add(
        "hsts-short-max-age",
        "low",
        "Strict-Transport-Security max-age is under one year",
        `The Strict-Transport-Security max-age is ${match[1]} seconds (under 31536000).`,
        { value: t(hstsValue, 500), maxAge: Number(match[1]) }
      );
    }
  }

  // X-Content-Type-Options.
  const xcto = docHeaders.get("x-content-type-options");
  if (headersKnown && xcto === undefined) {
    add(
      "x-content-type-options-missing",
      "low",
      "X-Content-Type-Options header is missing",
      "The document response carried no X-Content-Type-Options: nosniff header.",
      {}
    );
  } else if (xcto !== undefined && !xcto.split(",").every((part) => part.trim().toLowerCase() === "nosniff")) {
    add(
      "x-content-type-options-invalid",
      "low",
      "X-Content-Type-Options is not nosniff",
      "The X-Content-Type-Options header value is not 'nosniff'.",
      { value: t(xcto, 500) }
    );
  }

  // Clickjacking protection: either header/directive counts; an invalid
  // X-Frame-Options is ignored by browsers, so it is flagged as observed.
  const xfo = docHeaders.get("x-frame-options");
  // An EMPTY frame-ancestors directive carries no policy, so it is not
  // protection: the directive must name at least one source token.
  const hasFrameAncestors = cspPolicies.some((policy) => (policy.get("frame-ancestors")?.length ?? 0) > 0);
  if (headersKnown && xfo === undefined && !hasFrameAncestors) {
    add(
      "frame-protection-missing",
      "medium",
      "No clickjacking protection header",
      "The document carried neither X-Frame-Options nor a CSP frame-ancestors directive.",
      {}
    );
  } else if (xfo !== undefined && !hasFrameAncestors) {
    // Duplicate X-Frame-Options fields arrive comma-joined ("DENY, DENY"):
    // the first token carries a trailing comma that is not part of the value.
    const firstToken = (xfo.trim().split(/\s+/)[0] ?? "").replace(/,$/, "").toUpperCase();
    // ALLOW-FROM is deliberately NOT accepted: modern browsers ignore it,
    // so it leaves the page framable while looking protected.
    if (firstToken !== "DENY" && firstToken !== "SAMEORIGIN") {
      add(
        "x-frame-options-invalid",
        "low",
        "X-Frame-Options value is not recognised",
        "The X-Frame-Options value is neither DENY nor SAMEORIGIN, which browsers ignore (ALLOW-FROM is ignored by modern browsers).",
        { value: t(xfo, 500) }
      );
    }
  }

  if (headersKnown && !docHeaders.has("referrer-policy")) {
    add(
      "referrer-policy-missing",
      "low",
      "Referrer-Policy header is missing",
      "The document response carried no Referrer-Policy header.",
      {}
    );
  }
  if (headersKnown && !docHeaders.has("permissions-policy")) {
    add(
      "permissions-policy-missing",
      "low",
      "Permissions-Policy header is missing",
      "The document response carried no Permissions-Policy header.",
      {}
    );
  }

  // Server/version disclosure on the document response.
  for (const [header, label] of [
    ["server", "Server"],
    ["x-powered-by", "X-Powered-By"],
  ] as const) {
    const value = docHeaders.get(header);
    if (value === undefined) continue;
    const versionLike = /(?:^|[^0-9])\d+\.\d+/.test(value);
    const slug = header === "server" ? "server" : "x-powered-by";
    add(
      versionLike ? `${slug}-version-disclosure` : `${slug}-header-disclosure`,
      versionLike ? "low" : "info",
      `${label} header discloses ${versionLike ? "a version" : "the software"}`,
      `The document response carried a ${label} header${versionLike ? " with a version number" : ""}: ${t(value, 100)}.`,
      { header, value: t(value, 500) }
    );
  }

  // CORS: only the `*` + credentials combination is claimed — origin
  // reflection cannot be observed from captured responses.
  const corsSeen = new Set<string>();
  for (const entry of input.traffic) {
    const allowOrigin = headerValue(entry.responseHeaders, "access-control-allow-origin")?.trim();
    const allowCredentials = headerValue(entry.responseHeaders, "access-control-allow-credentials")
      ?.trim()
      .toLowerCase();
    if (allowOrigin !== "*" || allowCredentials !== "true") continue;
    if (corsSeen.has(entry.url)) continue;
    corsSeen.add(entry.url);
    add(
      "cors-wildcard-with-credentials",
      "high",
      "CORS allows any origin with credentials",
      "A response carried Access-Control-Allow-Origin: * together with Access-Control-Allow-Credentials: true.",
      { url: t(entry.url, 500), allowOrigin, allowCredentials: "true" }
    );
  }

  // Cookies (attribute metadata only — never values).
  const cookieIssuesOf = (meta: CookieMeta): string[] => {
    const issues: string[] = [];
    if (!meta.secure) {
      issues.push(
        meta.sameSite?.toLowerCase() === "none" ? "cookie-samesite-none-without-secure" : "cookie-missing-secure"
      );
    }
    if (!meta.httpOnly) issues.push("cookie-missing-httponly");
    if (meta.sameSite === null) issues.push("cookie-missing-samesite");
    return issues;
  };
  const cookieDeductionOf = (meta: CookieMeta): number =>
    cookieIssuesOf(meta).reduce(
      (sum, issue) =>
        sum +
        (issue === "cookie-missing-httponly" || issue === "cookie-missing-samesite"
          ? SEVERITY_DEDUCTION.low
          : SEVERITY_DEDUCTION.medium),
      0
    );
  const cookieMap = new Map<string, CookieMeta>();
  let ungeneratedCookieDeduction = 0;
  // Deduction already charged per distinct past-cap cookie key, so repeat
  // occurrences of the same cookie adjust its charge (last write wins,
  // like the retained map) instead of deducting once per occurrence.
  const pastCapDeductions = new Map<string, number>();
  // Canonical cookie domain: lower-cased with leading/trailing dots
  // stripped, so `Domain=.example.com`, `Domain=example.com` and
  // `Domain=EXAMPLE.COM.` are the one cookie they are in the browser.
  const canonicalCookieDomain = (domain: string): string =>
    domain.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  for (const entry of input.traffic) {
    // A host-only cookie (no Domain attribute) belongs to the host that
    // set it: use the setting entry's hostname as its effective domain,
    // so it can never collapse with a same-named cookie set (cleanly) by
    // another host. Path is part of cookie identity too.
    const entryHost = ((): string => {
      try {
        return normalizeHost(new URL(entry.url).hostname);
      } catch {
        return "";
      }
    })();
    for (const meta of entry.setCookies ?? []) {
      // Domain identity is case-insensitive; the name keeps its case, as
      // cookie names are case-sensitive.
      const domainKey =
        meta.domain !== undefined && canonicalCookieDomain(meta.domain) !== ""
          ? canonicalCookieDomain(meta.domain)
          : entryHost;
      const key = `${meta.name}\0${domainKey}\0${meta.path ?? "/"}`;
      if (!cookieMap.has(key) && cookieMap.size >= MAX_AUDIT_COOKIES) {
        const deduction = cookieDeductionOf(meta);
        ungeneratedCookieDeduction += deduction - (pastCapDeductions.get(key) ?? 0);
        pastCapDeductions.set(key, deduction);
        continue;
      }
      cookieMap.set(key, meta); // last write wins
    }
  }
  // The returned cookie list is capped at 100 (below); the score still
  // deducts for every retained cookie, and (arithmetically, above) for
  // distinct cookies past the retention cap.
  const sortedCookies = [...cookieMap.values()].sort(
    (a, b) =>
      compareStrings(a.name, b.name) ||
      compareStrings(a.domain ?? "", b.domain ?? "") ||
      compareStrings(a.path ?? "/", b.path ?? "/")
  );
  const cookies: AuditCookie[] = sortedCookies.map((meta) => ({
    name: meta.name,
    ...(meta.domain !== undefined ? { domain: meta.domain } : {}),
    ...(meta.path !== undefined ? { path: meta.path } : {}),
    flags: { secure: meta.secure, httpOnly: meta.httpOnly, sameSite: meta.sameSite },
    issues: cookieIssuesOf(meta),
  }));
  let generatedCookieFindings = 0;
  for (const cookie of cookies) {
    for (const issue of cookie.issues) {
      if (generatedCookieFindings >= MAX_AUDIT_COOKIE_FINDINGS) {
        ungeneratedCookieDeduction +=
          issue === "cookie-missing-httponly" || issue === "cookie-missing-samesite"
            ? SEVERITY_DEDUCTION.low
            : SEVERITY_DEDUCTION.medium;
        continue;
      }
      generatedCookieFindings++;
      const evidence: Record<string, unknown> = { cookie: cookie.name };
      if (cookie.domain !== undefined) evidence.domain = cookie.domain;
      if (cookie.path !== undefined) evidence.path = cookie.path;
      if (issue === "cookie-missing-secure") {
        add(
          issue,
          "medium",
          `Cookie ${cookie.name} has no Secure attribute`,
          `Cookie ${cookie.name} was set without the Secure attribute.`,
          evidence
        );
      } else if (issue === "cookie-samesite-none-without-secure") {
        add(
          issue,
          "medium",
          `Cookie ${cookie.name} is SameSite=None without Secure`,
          `Cookie ${cookie.name} was set with SameSite=None but no Secure attribute, which browsers reject.`,
          evidence
        );
      } else if (issue === "cookie-missing-httponly") {
        add(
          issue,
          "low",
          `Cookie ${cookie.name} has no HttpOnly attribute`,
          `Cookie ${cookie.name} was set without HttpOnly, so page script can read it.`,
          evidence
        );
      } else {
        add(
          issue,
          "low",
          `Cookie ${cookie.name} has no SameSite attribute`,
          `Cookie ${cookie.name} was set without a SameSite attribute.`,
          evidence
        );
      }
    }
  }

  // Mixed content: HTTP subresources on an HTTPS page, from both the
  // traffic log and the DOM (a blocked mixed subresource may leave no
  // traffic entry on some stacks).
  const mixedMap = new Map<string, AuditMixedContent>();
  if (pageProtocol === "https:") {
    for (const entry of input.traffic) {
      if (entry.resourceType.toLowerCase() === "document") continue;
      try {
        if (new URL(entry.url).protocol !== "http:") continue;
      } catch {
        continue;
      }
      const item: AuditMixedContent = { url: t(entry.url, 500), kind: t(entry.resourceType, 50), source: "traffic" };
      // Deduped by URL+kind across BOTH sources (traffic preferred): the
      // same subresource seen in traffic and in the DOM is one loaded
      // subresource, not two. The key uses the UNTRUNCATED values — two
      // distinct long URLs sharing a 500-char prefix must not collapse.
      const key = `${entry.url}\0${entry.resourceType}`;
      if (!mixedMap.has(key)) mixedMap.set(key, item);
    }
    for (const sub of input.dom.subresources) {
      let resolved: URL;
      try {
        resolved = new URL(sub.url, pageUrl);
      } catch {
        continue;
      }
      if (resolved.protocol !== "http:") continue;
      const item: AuditMixedContent = { url: t(resolved.href, 500), kind: t(sub.kind, 50), source: "dom" };
      const key = `${resolved.href}\0${sub.kind}`;
      if (!mixedMap.has(key)) mixedMap.set(key, item);
    }
  }
  const mixedContent = [...mixedMap.values()].sort(
    (a, b) => compareStrings(a.url, b.url) || compareStrings(a.kind, b.kind) || compareStrings(a.source, b.source)
  );
  if (mixedContent.length > 0) {
    add(
      "mixed-content",
      "high",
      "Mixed content on an HTTPS page",
      `${mixedContent.length} HTTP subresource(s) were loaded by this HTTPS page.`,
      { count: mixedContent.length, urls: mixedContent.slice(0, 5).map((m) => m.url) }
    );
  }

  // Forms (DOM order): findings cover every form; only the returned list
  // is capped at 50, below.
  const forms: AuditForm[] = [];
  for (const form of input.dom.forms) {
    let action = form.action;
    let insecure = false;
    try {
      const resolved = new URL(form.action === "" ? pageUrl : form.action, pageUrl);
      action = resolved.href;
      insecure = resolved.protocol === "http:";
    } catch {
      /* keep the raw action; insecure stays false */
    }
    const shaped: AuditForm = {
      action: t(action, 500),
      method: t(form.method.toUpperCase() || "GET", 20),
      insecure,
      hasPasswordField: form.hasPasswordField,
    };
    forms.push(shaped);
    if (form.hasPasswordField && insecure) {
      add(
        "password-form-insecure-action",
        "high",
        "Password form posts over HTTP",
        "A form with a password field submits to an HTTP URL.",
        { action: shaped.action, method: shaped.method }
      );
    } else if (form.hasPasswordField && pageProtocol === "http:") {
      add(
        "password-field-on-insecure-page",
        "high",
        "Password field on an HTTP page",
        "A password field is present on a page loaded over HTTP.",
        { action: shaped.action, method: shaped.method }
      );
    } else if (insecure && pageProtocol === "https:") {
      add(
        "form-insecure-action",
        "low",
        "Form downgrades from HTTPS to HTTP",
        "A form on this HTTPS page submits to an HTTP URL.",
        { action: shaped.action, method: shaped.method }
      );
    }
  }

  // Third parties, aggregated by domain from the traffic log.
  interface ThirdPartyAcc {
    requests: number;
    types: Set<string>;
    bytes: number;
  }
  const thirdMap = new Map<string, ThirdPartyAcc>();
  const thirdPartyScriptDomains = new Set<string>();
  const noteThirdPartyScriptHost = (host: string): void => {
    const h = normalizeHost(host);
    if (h !== "" && isThirdPartyHost(h, pageHost)) thirdPartyScriptDomains.add(h);
  };
  for (const entry of input.traffic) {
    let host: string;
    try {
      host = new URL(entry.url).hostname;
    } catch {
      continue;
    }
    if (!isThirdPartyHost(host, pageHost)) continue;
    const domain = t(normalizeHost(host), 253);
    let acc = thirdMap.get(domain);
    if (!acc) {
      acc = { requests: 0, types: new Set(), bytes: 0 };
      thirdMap.set(domain, acc);
    }
    acc.requests++;
    acc.types.add(t(entry.resourceType, 50));
    if (entry.sizeBytes !== undefined && Number.isFinite(entry.sizeBytes)) acc.bytes += Math.max(0, entry.sizeBytes);
    if (entry.resourceType.toLowerCase() === "script") noteThirdPartyScriptHost(host);
  }
  const thirdParties: AuditThirdParty[] = [...thirdMap.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .slice(0, 50)
    .map(([domain, acc]) => ({
      domain,
      requests: acc.requests,
      types: [...acc.types].sort().slice(0, 20),
      bytes: acc.bytes,
    }));

  // Subresource integrity on cross-origin scripts/styles (DOM), and the
  // third-party-script observation (DOM union traffic script hosts).
  const sriSeen = new Set<string>();
  for (const sub of input.dom.subresources.slice(0, 500)) {
    const kind = sub.kind.toLowerCase();
    if (kind !== "script" && kind !== "stylesheet") continue;
    let resolved: URL;
    try {
      resolved = new URL(sub.url, pageUrl);
    } catch {
      continue;
    }
    if (kind === "script") noteThirdPartyScriptHost(resolved.hostname);
    if (parsedPage === null || resolved.origin === parsedPage.origin) continue;
    if (sub.integrity !== undefined && sub.integrity !== null && sub.integrity.trim() !== "") continue;
    const key = `${kind}\0${resolved.href}`;
    if (sriSeen.has(key)) continue;
    sriSeen.add(key);
    add(
      "missing-subresource-integrity",
      "low",
      `Missing subresource integrity on a cross-origin ${kind}`,
      `A cross-origin ${kind} was loaded without an integrity attribute.`,
      { url: t(resolved.href, 500), kind }
    );
  }
  if (thirdPartyScriptDomains.size > 0) {
    const domains = [...thirdPartyScriptDomains].sort();
    add(
      "third-party-scripts",
      "info",
      "Third-party scripts loaded",
      `${domains.length} third-party script origin(s) served scripts to this page.`,
      { domains: domains.slice(0, 10).map((d) => t(d, 253)), count: domains.length }
    );
  }

  findings.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      compareStrings(a.id, b.id) ||
      compareStrings(a.title, b.title) ||
      compareStrings(a.detail, b.detail)
  );
  const score = Math.max(
    0,
    100 - findings.reduce((sum, f) => sum + SEVERITY_DEDUCTION[f.severity], 0) - ungeneratedCookieDeduction
  );
  return {
    url: t(pageUrl, 4096),
    score,
    findings: findings.slice(0, 100),
    headers: { present, missing },
    thirdParties,
    cookies: cookies.slice(0, 100),
    mixedContent: mixedContent.slice(0, 50),
    forms: forms.slice(0, 50),
  };
}

// --- performance_metrics -------------------------------------------------------

/** Published Core Web Vitals rating thresholds (good / poor boundaries). */
export const METRIC_THRESHOLDS = {
  lcp: { good: 2500, poor: 4000 },
  cls: { good: 0.1, poor: 0.25 },
  ttfb: { good: 800, poor: 1800 },
  fcp: { good: 1800, poor: 3000 },
} as const;

export type MetricRating = "good" | "needs-improvement" | "poor" | null;

/** Rate one metric value against its good/poor thresholds. Boundaries are
 * inclusive on the better side (exactly 2500ms LCP is still "good"). A
 * missing value rates null — never a guess. */
export function rateMetric(value: number | null | undefined, good: number, poor: number): MetricRating {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return null;
  if (value <= good) return "good";
  if (value <= poor) return "needs-improvement";
  return "poor";
}

export interface RawPerfResource {
  url: string;
  durationMs?: number | null;
  transferSize?: number | null;
  initiatorType?: string | null;
  /** PerformanceEntry startTime; the collector uses it to dedupe observer
   * entries against the timeline. Shaping ignores it. */
  startTime?: number | null;
}

export interface RawPerformanceMetrics {
  url: string;
  navigation?: {
    ttfbMs?: number | null;
    domContentLoadedMs?: number | null;
    loadMs?: number | null;
    transferSize?: number | null;
    type?: string | null;
  } | null;
  paint?: {
    fcpMs?: number | null;
    lcpMs?: number | null;
    lcpElement?: { tag?: string | null; id?: string | null; className?: string | null } | null;
  } | null;
  cls?: number | null;
  /** Individual layout shifts (value + start time) when the collector
   * captured them: CLS is then the largest session-window sum, not the
   * lifetime total (see clsFromShifts). */
  layoutShifts?: { value: number; startTime: number; hadRecentInput?: boolean }[];
  longTasks?: { count?: number | null; totalMs?: number | null } | null;
  resources?: RawPerfResource[];
  resourceTotal?: number | null;
  memory?: { usedJSHeapSize?: number | null; totalJSHeapSize?: number | null; jsHeapSizeLimit?: number | null } | null;
}

export interface PerfResource {
  url: string;
  durationMs: number | null;
  transferSize: number | null;
  initiatorType: string;
}

export interface PerformanceMetrics {
  url: string;
  navigation: {
    ttfbMs: number | null;
    domContentLoadedMs: number | null;
    loadMs: number | null;
    transferSize: number | null;
    type: string | null;
  };
  paint: { fcpMs: number | null; lcpMs: number | null; lcpElement?: string };
  cls: number | null;
  longTasks: { count: number | null; totalMs: number | null };
  resources: { count: number; byType: Record<string, number>; slowest: PerfResource[]; largest: PerfResource[] };
  memory?: { usedJSHeapSize: number | null; totalJSHeapSize: number | null; jsHeapSizeLimit: number | null };
  ratings: { lcp: MetricRating; cls: MetricRating; ttfb: MetricRating; fcp: MetricRating };
}

/** Core Web Vitals CLS: the largest SESSION-WINDOW sum of layout shifts,
 * where a new window starts after a gap of more than 1s between shifts or
 * when the window would span more than 5s. Shifts with recent input are
 * excluded, as the spec requires. Exported for tests. */
export function clsFromShifts(
  shifts: readonly { value: number; startTime: number; hadRecentInput?: boolean }[]
): number {
  const usable = shifts
    .filter((s) => s.hadRecentInput !== true && Number.isFinite(s.value) && Number.isFinite(s.startTime) && s.value > 0)
    .sort((a, b) => a.startTime - b.startTime);
  let maxSum = 0;
  let windowSum = 0;
  let windowStart = 0;
  let lastStart = 0;
  for (const shift of usable) {
    if (windowSum > 0 && (shift.startTime - lastStart > 1000 || shift.startTime - windowStart > 5000)) {
      maxSum = Math.max(maxSum, windowSum);
      windowSum = 0;
      windowStart = shift.startTime;
    }
    if (windowSum === 0) windowStart = shift.startTime;
    windowSum += shift.value;
    lastStart = shift.startTime;
  }
  return Math.max(maxSum, windowSum);
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundMs(value: number | null | undefined): number | null {
  const n = finiteOrNull(value);
  return n !== null && n >= 0 ? Math.round(n) : null;
}

function roundNonNegativeInt(value: number | null | undefined): number | null {
  const n = finiteOrNull(value);
  return n !== null && n >= 0 ? Math.round(n) : null;
}

/**
 * Shape raw in-page performance data into the returned form: every
 * unreported field is null (never fabricated), resources reduce to the
 * top-10 slowest/largest, and the ratings are the published Core Web
 * Vitals thresholds applied by `rateMetric`.
 */
export function shapePerformanceMetrics(raw: RawPerformanceMetrics): PerformanceMetrics {
  const nav = raw.navigation ?? null;
  const paint = raw.paint ?? null;

  let lcpElement: string | undefined;
  const rawElement = paint?.lcpElement ?? null;
  if (rawElement && rawElement.tag) {
    let description = t(rawElement.tag.toLowerCase(), 50);
    const id = rawElement.id ? t(rawElement.id.trim(), 50) : "";
    if (id !== "") description += `#${id}`;
    const classes = (rawElement.className ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 3)
      .map((c) => t(c, 30));
    if (classes.length > 0) description += `.${classes.join(".")}`;
    lcpElement = t(description, 100);
  }

  const resources: PerfResource[] = (raw.resources ?? []).map((r) => ({
    url: t(r.url, 500),
    durationMs: roundMs(r.durationMs),
    transferSize: roundNonNegativeInt(r.transferSize),
    initiatorType: t(r.initiatorType ?? "", 50) || "other",
  }));
  const byType: Record<string, number> = {};
  for (const r of resources) byType[r.initiatorType] = (byType[r.initiatorType] ?? 0) + 1;
  const byUrlAsc = (a: PerfResource, b: PerfResource): number => compareStrings(a.url, b.url);
  const slowest = [...resources]
    .sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1) || byUrlAsc(a, b))
    .slice(0, 10);
  const largest = [...resources]
    .sort((a, b) => (b.transferSize ?? -1) - (a.transferSize ?? -1) || byUrlAsc(a, b))
    .slice(0, 10);
  const resourceTotal = roundNonNegativeInt(raw.resourceTotal);
  const count = resourceTotal ?? resources.length;

  const ttfbMs = roundMs(nav?.ttfbMs);
  const fcpMs = roundMs(paint?.fcpMs);
  const lcpMs = roundMs(paint?.lcpMs);
  const clsRaw = raw.layoutShifts !== undefined ? clsFromShifts(raw.layoutShifts) : finiteOrNull(raw.cls);
  const cls = clsRaw !== null && clsRaw >= 0 ? Math.round(clsRaw * 10000) / 10000 : null;

  const paintOut: PerformanceMetrics["paint"] = { fcpMs, lcpMs };
  if (lcpElement !== undefined) paintOut.lcpElement = lcpElement;

  const result: PerformanceMetrics = {
    url: t(raw.url, 4096),
    navigation: {
      ttfbMs,
      domContentLoadedMs: roundMs(nav?.domContentLoadedMs),
      loadMs: roundMs(nav?.loadMs),
      transferSize: roundNonNegativeInt(nav?.transferSize),
      type: nav?.type ? t(nav.type, 50) : null,
    },
    paint: paintOut,
    cls,
    // Unreported stays null like every other field: a fabricated
    // {count: 0, totalMs: 0} would claim the browser measured no long
    // tasks when it never reported any.
    longTasks: {
      count: roundNonNegativeInt(raw.longTasks?.count),
      totalMs: roundMs(raw.longTasks?.totalMs),
    },
    resources: { count, byType, slowest, largest },
    ratings: {
      lcp: rateMetric(lcpMs, METRIC_THRESHOLDS.lcp.good, METRIC_THRESHOLDS.lcp.poor),
      cls: rateMetric(cls, METRIC_THRESHOLDS.cls.good, METRIC_THRESHOLDS.cls.poor),
      ttfb: rateMetric(ttfbMs, METRIC_THRESHOLDS.ttfb.good, METRIC_THRESHOLDS.ttfb.poor),
      fcp: rateMetric(fcpMs, METRIC_THRESHOLDS.fcp.good, METRIC_THRESHOLDS.fcp.poor),
    },
  };
  if (raw.memory) {
    const memory = {
      usedJSHeapSize: roundNonNegativeInt(raw.memory.usedJSHeapSize),
      totalJSHeapSize: roundNonNegativeInt(raw.memory.totalJSHeapSize),
      jsHeapSizeLimit: roundNonNegativeInt(raw.memory.jsHeapSizeLimit),
    };
    if (memory.usedJSHeapSize !== null || memory.totalJSHeapSize !== null || memory.jsHeapSizeLimit !== null) {
      result.memory = memory;
    }
  }
  return result;
}

// --- snapshot diff --------------------------------------------------------------

const MAX_DIFF_LINE_PRODUCT = 4_000_000;
const REF_TOKEN_RE = /\[ref=(?:f\d+)?e\d+\]/g;

/** Replace every `[ref=...]` token with a fixed placeholder, so lines are
 * matched by content rather than by ref number. Ref numbers are assigned
 * in snapshot order, so inserting one element renumbers every later ref —
 * a raw line diff would report the whole tail as changed. */
export function maskSnapshotRefs(line: string): string {
  return line.replace(REF_TOKEN_RE, "[ref={ref}]");
}

function snapshotIndent(line: string): number {
  let indent = 0;
  while (indent < line.length && line[indent] === " ") indent++;
  return indent;
}

/** Mark the line positions that are ancestors of a changed line, in one
 * stack pass. A line's subtree ends at the next line whose indent is
 * <= its own (the stack pops every open line with indent >= the new
 * line's); an equal line is an ancestor of some changed line exactly
 * when a changed line lies inside its subtree — checked for all lines
 * at once with a prefix count of changed lines. The naive form (walk
 * up from every changed line) is quadratic on a flat page whose body
 * is emptied: tens of thousands of removed lines each scanning to the
 * root, freezing the event loop. */
function ancestorPositions(
  lines: string[],
  indents: number[],
  changed: ReadonlySet<number>,
  equalOpByIndex: ReadonlyMap<number, number>,
  contextOps: Set<number>
): void {
  const n = lines.length;
  const subtreeEnd = new Array<number>(n).fill(n);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    const indent = indents[i] as number;
    while (stack.length > 0 && (indents[stack[stack.length - 1] as number] as number) >= indent) {
      subtreeEnd[stack.pop() as number] = i;
    }
    stack.push(i);
  }
  // prefix[k] = number of changed lines among lines[0..k-1].
  const prefix = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefix[i + 1] = (prefix[i] as number) + (changed.has(i) ? 1 : 0);
  }
  for (const [index, pos] of equalOpByIndex) {
    const end = subtreeEnd[index] as number;
    if ((prefix[end] as number) - (prefix[index + 1] as number) > 0) contextOps.add(pos);
  }
}

type DiffOp =
  | { kind: "equal"; prevIndex: number; nextIndex: number }
  | { kind: "remove"; prevIndex: number }
  | { kind: "add"; nextIndex: number };

/**
 * Diff two snapshot texts line by line (LCS over ref-masked lines).
 *
 * Output: a header stating the added/removed counts and that all refs in
 * the new snapshot are valid (including refs on lines not shown), then
 * `-` removed lines (with their stale ref masked to `[ref=removed]` so
 * they cannot be mistaken for usable refs), `+` added lines carrying the
 * NEW refs, and unchanged ancestor lines (indent-ancestors of a change,
 * in the new snapshot's own `[ref=...]` numbering) as context so each
 * change can be located in the tree. Returns null when the LCS table
 * would exceed the size guard — the caller falls back to the full
 * snapshot rather than trusting a degraded diff.
 */
export function diffSnapshotTexts(previous: string, next: string): string | null {
  const prevLines = previous.split("\n");
  const nextLines = next.split("\n");
  const n = prevLines.length;
  const m = nextLines.length;
  if ((n + 1) * (m + 1) > MAX_DIFF_LINE_PRODUCT) return null;
  // Intern masked lines to integer ids: the DP compares ints, so its cost
  // is cells only — not cells × line length. Each distinct line is hashed
  // once (linear in the input, which the snapshot cap already bounds).
  const lineIds = new Map<string, number>();
  const intern = (lines: string[]): number[] =>
    lines.map((line) => {
      const masked = maskSnapshotRefs(line);
      let id = lineIds.get(masked);
      if (id === undefined) {
        id = lineIds.size;
        lineIds.set(masked, id);
      }
      return id;
    });
  const prevMasked = intern(prevLines);
  const nextMasked = intern(nextLines);

  // LCS lengths over suffixes, in one flat Uint32Array.
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        prevMasked[i] === nextMasked[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && prevMasked[i] === nextMasked[j]) {
      ops.push({ kind: "equal", prevIndex: i, nextIndex: j });
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i * width + j + 1] > dp[(i + 1) * width + j])) {
      ops.push({ kind: "add", nextIndex: j });
      j++;
    } else {
      ops.push({ kind: "remove", prevIndex: i as number });
      i++;
    }
  }

  // Mark equal ops that are ancestors of a change (an ancestor is the
  // first line above a changed line with a strictly smaller indent, then
  // the first above that with a smaller indent still, to the root) —
  // in one linear pass per side, not a rescan per changed line.
  const equalOpByPrev = new Map<number, number>();
  const equalOpByNext = new Map<number, number>();
  const changedPrev = new Set<number>();
  const changedNext = new Set<number>();
  let added = 0;
  let removed = 0;
  ops.forEach((op, pos) => {
    if (op.kind === "equal") {
      equalOpByPrev.set(op.prevIndex, pos);
      equalOpByNext.set(op.nextIndex, pos);
    } else if (op.kind === "add") {
      added++;
      changedNext.add(op.nextIndex);
    } else {
      removed++;
      changedPrev.add(op.prevIndex);
    }
  });
  const contextOps = new Set<number>();
  if (changedPrev.size > 0) {
    ancestorPositions(prevLines, prevLines.map(snapshotIndent), changedPrev, equalOpByPrev, contextOps);
  }
  if (changedNext.size > 0) {
    ancestorPositions(nextLines, nextLines.map(snapshotIndent), changedNext, equalOpByNext, contextOps);
  }

  const lines = [
    `[snapshot diff: ${added} added, ${removed} removed; ${n} -> ${m} lines. ` +
      `All refs in the new snapshot are valid, including refs on lines not shown.]`,
  ];
  for (let pos = 0; pos < ops.length; pos++) {
    const op = ops[pos] as DiffOp;
    if (op.kind === "equal") {
      if (contextOps.has(pos)) lines.push(`  ${nextLines[op.nextIndex] as string}`);
    } else if (op.kind === "add") {
      lines.push(`+ ${nextLines[op.nextIndex] as string}`);
    } else {
      lines.push(`- ${(prevLines[op.prevIndex] as string).replace(REF_TOKEN_RE, "[ref=removed]")}`);
    }
  }
  return lines.join("\n");
}
