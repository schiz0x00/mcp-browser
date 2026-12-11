// Pure decision and shaping helpers for the newer tools: dialog policy
// resolution, scroll-mode validation, emulation state merging, and
// query_elements result shaping. No browser, config, or I/O dependencies,
// so every rule here is unit-testable without launching Chromium
// (see the analysis tests in src/selftest.ts).

/** How a JavaScript dialog is answered. */
export type DialogAction = "accept" | "dismiss";

/** A dialog-handling policy: what to do, and (for a prompt that is
 * accepted) what text to supply. `promptText` is meaningless for a
 * dismissal, so `sanitizeDialogPolicy` drops it there. */
export interface DialogPolicy {
  action: DialogAction;
  promptText?: string;
}

/** The policy for one caller-supplied `set_dialog_handler` request,
 * normalised: prompt text only survives an accept. */
export function sanitizeDialogPolicy(action: DialogAction, promptText?: string): DialogPolicy {
  return action === "accept" && promptText !== undefined ? { action, promptText } : { action };
}

/**
 * Which policy answers one dialog, and whether a one-shot (`once`) policy
 * is consumed by it. A `beforeunload` dialog is always accepted — the
 * navigation must never be blocked by a dismiss policy — and it does not
 * consume a one-shot policy, which was meant for the next *user* dialog.
 */
export function effectiveDialogPolicy(
  base: DialogPolicy,
  once: DialogPolicy | undefined,
  dialogType: string
): { policy: DialogPolicy; consumeOnce: boolean } {
  if (dialogType === "beforeunload") return { policy: { action: "accept" }, consumeOnce: false };
  if (once !== undefined) return { policy: once, consumeOnce: true };
  return { policy: base, consumeOnce: false };
}

/** The `scroll` tool's arguments: exactly one mode must be given. */
export interface ScrollArgs {
  ref?: string;
  to?: "top" | "bottom";
  deltaX?: number;
  deltaY?: number;
}

export type ScrollMode = "ref" | "to" | "delta";

/**
 * The single mode `scroll` was called in. `deltaX` and `deltaY` together
 * are one (delta) mode; combining that with `ref` or `to` is rejected, as
 * is giving no mode at all — silently doing nothing helps no caller.
 */
export function scrollMode(args: ScrollArgs): ScrollMode {
  const modes: ScrollMode[] = [];
  if (args.ref !== undefined) modes.push("ref");
  if (args.to !== undefined) modes.push("to");
  if (args.deltaX !== undefined || args.deltaY !== undefined) modes.push("delta");
  if (modes.length === 0) {
    throw new Error("`scroll` requires exactly one of `ref`, `to`, or `deltaX`/`deltaY` — none was given");
  }
  if (modes.length > 1) {
    throw new Error("`scroll` takes exactly one of `ref`, `to`, or `deltaX`/`deltaY` — combine them into one mode");
  }
  return modes[0];
}

/** True when the viewport has reached the bottom of the scrollable page
 * (within a pixel, for sub-pixel scrolling). */
export function isAtBottom(scrollY: number, viewportHeight: number, scrollHeight: number): boolean {
  return scrollY + viewportHeight >= scrollHeight - 1;
}

/** Per-tab emulation overrides, as currently in force on one tab. */
export interface EmulationState {
  viewport?: { width: number; height: number };
  colorScheme?: "light" | "dark" | "no-preference";
  reducedMotion?: "reduce" | "no-preference";
  media?: "screen" | "print";
  userAgent?: string;
  locale?: string;
  timezoneId?: string;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
}

/** One `emulate` call: fields to set on top of the current state, or
 * `reset: true` to clear every override on the tab. */
export interface EmulationPatch extends EmulationState {
  reset?: boolean;
}

/**
 * Whether `timezoneId` names a timezone ICU knows. Chrome's
 * `Emulation.setTimezoneOverride` silently accepts an unknown zone (it
 * just never takes effect), so validity cannot be left to the CDP
 * round-trip: `Intl.DateTimeFormat` throws a RangeError for a zone it
 * does not recognise, which is the reliable check. A backend running a
 * newer tz database than this Node is the accepted false-negative risk.
 */
export function isValidTimezoneId(timezoneId: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone: timezoneId });
    return true;
  } catch {
    return false;
  }
}

/** True when a patch asks for anything at all — at least one field, or a
 * reset. (`reset: false` on its own asks for nothing.) */
export function hasEmulationPatch(patch: EmulationPatch): boolean {
  return (
    patch.reset === true ||
    patch.viewport !== undefined ||
    patch.colorScheme !== undefined ||
    patch.reducedMotion !== undefined ||
    patch.media !== undefined ||
    patch.userAgent !== undefined ||
    patch.locale !== undefined ||
    patch.timezoneId !== undefined ||
    patch.geolocation !== undefined
  );
}

/**
 * The state after applying `patch` to `current`: a reset clears
 * everything first (fields given alongside `reset` are then applied on
 * top of the cleared state, not silently discarded), otherwise each
 * given field replaces the stored one and fields the patch leaves out
 * keep their current values. Pure — neither argument is mutated.
 */
export function mergeEmulation(current: EmulationState, patch: EmulationPatch): EmulationState {
  const next: EmulationState = patch.reset === true ? {} : { ...current };
  if (patch.viewport !== undefined) next.viewport = { ...patch.viewport };
  if (patch.colorScheme !== undefined) next.colorScheme = patch.colorScheme;
  if (patch.reducedMotion !== undefined) next.reducedMotion = patch.reducedMotion;
  if (patch.media !== undefined) next.media = patch.media;
  if (patch.userAgent !== undefined) next.userAgent = patch.userAgent;
  if (patch.locale !== undefined) next.locale = patch.locale;
  if (patch.timezoneId !== undefined) next.timezoneId = patch.timezoneId;
  if (patch.geolocation !== undefined) next.geolocation = { ...patch.geolocation };
  return next;
}

/** A copy of an emulation state deep enough that mutating the copy's
 * nested objects (`viewport`, `geolocation`) cannot reach the original. */
export function cloneEmulation(state: EmulationState): EmulationState {
  const copy: EmulationState = { ...state };
  if (state.viewport !== undefined) copy.viewport = { ...state.viewport };
  if (state.geolocation !== undefined) copy.geolocation = { ...state.geolocation };
  return copy;
}

/** Truncate to at most `maxChars` characters, never splitting a surrogate
 * pair. */
export function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

/** Inner text as `query_elements` reports it: whitespace collapsed to
 * single spaces, trimmed, and capped at 500 characters. */
export function normalizeElementText(text: string): string {
  return truncateChars(text.replace(/\s+/g, " ").trim(), 500);
}

/** One element as read out of the page by `query_elements`, before the
 * per-field caps are applied. */
export interface QueriedElementRaw {
  tag: string;
  text: string;
  visible: boolean;
  attributes: Record<string, string>;
  href?: string;
  src?: string;
}

/** One `query_elements` element in its returned shape: text capped at
 * 500 characters, attribute values at 1024, and `href`/`src` URLs at
 * 4096 — every string here is page-controlled. */
export interface QueriedElement {
  index: number;
  tag: string;
  text: string;
  visible: boolean;
  attributes: Record<string, string>;
  href?: string;
  src?: string;
}

/** The fields `get_traffic` can filter a tab's log by. All optional; the
 * ones present must all match. */
export interface TrafficFilter {
  urlContains?: string;
  resourceType?: string;
  method?: string;
  statusMin?: number;
  statusMax?: number;
  failedOnly?: boolean;
  sinceId?: number;
  mimeContains?: string;
}

/** The slice of a traffic entry the filters read — `TrafficEntry` in
 * browser.ts satisfies this structurally, which keeps this module free of
 * the browser dependency. */
export interface TrafficLike {
  id: number;
  url: string;
  resourceType: string;
  method: string;
  status?: number;
  failure?: string;
  mimeType?: string;
}

/** True when one traffic entry passes every field present in `filter`.
 * `statusMin > statusMax` is the caller's error to reject (see
 * filterTraffic); here it simply matches nothing. Method and MIME
 * comparisons are case-insensitive because header values and method
 * spellings from a page are not normalized. */
export function trafficEntryMatches(entry: TrafficLike, filter: TrafficFilter): boolean {
  if (filter.urlContains !== undefined && !entry.url.includes(filter.urlContains)) return false;
  if (filter.resourceType !== undefined && entry.resourceType !== filter.resourceType) return false;
  if (filter.method !== undefined && entry.method.toLowerCase() !== filter.method.toLowerCase()) return false;
  if (filter.statusMin !== undefined && (entry.status === undefined || entry.status < filter.statusMin)) return false;
  if (filter.statusMax !== undefined && (entry.status === undefined || entry.status > filter.statusMax)) return false;
  if (filter.failedOnly && entry.failure === undefined && (entry.status === undefined || entry.status < 400)) {
    return false;
  }
  if (filter.sinceId !== undefined && entry.id <= filter.sinceId) return false;
  if (
    filter.mimeContains !== undefined &&
    !(entry.mimeType ?? "").toLowerCase().includes(filter.mimeContains.toLowerCase())
  ) {
    return false;
  }
  return true;
}

/** The `get_traffic` filtered set. An inverted status range is rejected
 * rather than silently matching nothing, since it is always a caller bug. */
export function filterTraffic<T extends TrafficLike>(entries: T[], filter: TrafficFilter): T[] {
  if (filter.statusMin !== undefined && filter.statusMax !== undefined && filter.statusMin > filter.statusMax) {
    throw new Error(`Invalid status range: statusMin (${filter.statusMin}) must be <= statusMax (${filter.statusMax})`);
  }
  return entries.filter((entry) => trafficEntryMatches(entry, filter));
}

/** The filter `wait_for_response` resolves on: a completed response (one
 * that has a status) whose id is after `sinceId` (default 0 = the whole
 * log) and whose URL/method/status match the given fields. */
export interface ResponseMatchFilter {
  urlContains: string;
  method?: string;
  status?: number;
  sinceId?: number;
}

export function isResponseMatch(entry: TrafficLike, filter: ResponseMatchFilter): boolean {
  if (entry.status === undefined) return false; // no response yet (or it failed)
  if (entry.id <= (filter.sinceId ?? 0)) return false;
  if (!entry.url.includes(filter.urlContains)) return false;
  if (filter.method !== undefined && entry.method.toLowerCase() !== filter.method.toLowerCase()) return false;
  if (filter.status !== undefined && entry.status !== filter.status) return false;
  return true;
}

/** One step of a `run_steps` result, in its returned shape. */
export interface RunStepResult {
  index: number;
  tool: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  durationMs: number;
}

export interface RunStepsPayload {
  completed: number;
  failed: number;
  results: RunStepResult[];
}

const TRUNCATED_MARKER = "[...truncated...]";

/** Halve a string (plus marker), always making it shorter: for a string
 * barely longer than the marker, the minimal marker alone is shorter than
 * content-plus-marker would be. */
function shortenString(text: string): string {
  if (text.length <= TRUNCATED_MARKER.length + 8) return TRUNCATED_MARKER;
  // Half by CODE POINTS, not UTF-16 units: slicing at length/2 can leave a
  // lone high surrogate when an astral character straddles the midpoint.
  const chars = Array.from(text);
  const candidate = chars.slice(0, Math.floor(chars.length / 2)).join("") + TRUNCATED_MARKER;
  return candidate.length < text.length ? candidate : TRUNCATED_MARKER;
}

function prettyBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value, null, 2)).length;
}

/** Byte length and line count of a value's pretty JSON: when a step
 * field changes, its contribution to the pretty payload document
 * changes by the pretty delta plus 6 bytes per gained/lost line (the
 * `results[].result` depth) — exact enough to account incrementally
 * instead of re-serializing the whole payload every round. */
function prettyInfo(value: unknown): { bytes: number; lines: number } {
  const text = JSON.stringify(value, null, 2) ?? "";
  return { bytes: new TextEncoder().encode(text).length, lines: text.split("\n").length };
}

/**
 * Bound a `run_steps` payload to `maxBytes` of pretty-printed JSON by
 * repeatedly shortening the largest step result (or error), largest first,
 * until it fits. A shortened string keeps a `[...truncated...]` marker; a
 * shortened structured result becomes `{ truncated: true, preview }` with
 * the preview halved on later rounds. The payload stays valid JSON
 * throughout — unlike the text() backstop, which would cut the raw JSON
 * mid-string. The input is not mutated.
 */
export function boundRunSteps(payload: RunStepsPayload, maxBytes: number): RunStepsPayload {
  const bounded: RunStepsPayload = {
    completed: payload.completed,
    failed: payload.failed,
    results: payload.results.map((r) => ({ ...r })),
  };
  // Incremental accounting: each field's pretty size is computed ONCE,
  // and only the shortened field is re-measured per round, so the loop
  // stays linear on a payload of megabyte-sized step results instead of
  // re-stringifying the whole document every round.
  const fieldOf = (step: RunStepResult): unknown =>
    step.ok ? ("result" in step ? step.result : undefined) : step.error;
  const shortenField = (step: RunStepResult): void => {
    if (!step.ok) {
      step.error = shortenString(step.error ?? "");
    } else if (typeof step.result === "string") {
      step.result = shortenString(step.result);
    } else if (
      step.result !== null &&
      typeof step.result === "object" &&
      (step.result as { truncated?: unknown }).truncated === true &&
      typeof (step.result as { preview?: unknown }).preview === "string"
    ) {
      const preview = (step.result as { preview: string }).preview;
      step.result = { truncated: true, preview: shortenString(preview) };
    } else {
      const serialized = JSON.stringify(step.result) ?? "";
      step.result = { truncated: true, preview: shortenString(serialized) };
    }
  };
  const sizes = bounded.results.map((step) => {
    const candidate = fieldOf(step);
    return candidate === undefined ? null : prettyInfo(candidate);
  });
  let total = prettyBytes(bounded);
  let guard = 0;
  while (total > maxBytes && guard++ < 1000) {
    // Pick the largest truncatable field across all steps (cached sizes).
    let pick = -1;
    let pickSize = 0;
    sizes.forEach((info, i) => {
      if (info !== null && info.bytes > pickSize) {
        pick = i;
        pickSize = info.bytes;
      }
    });
    // Nothing left worth shortening (or the overhead alone busts the cap):
    // return what we have rather than loop forever.
    if (pick === -1 || pickSize <= TRUNCATED_MARKER.length + 16) break;

    const step = bounded.results[pick] as RunStepResult;
    const before = sizes[pick] as { bytes: number; lines: number };
    shortenField(step);
    const after = prettyInfo(fieldOf(step));
    sizes[pick] = after;
    total += after.bytes - before.bytes + 6 * (after.lines - before.lines);
  }
  // The accounting is exact for string fields and near-exact for
  // structured ones; one real measure at the end corrects any drift by
  // continuing against the true total if still over.
  if (prettyBytes(bounded) > maxBytes) {
    // Drift correction pass: fall back to measuring the true total each
    // round, but still only re-measuring the one shortened field.
    let trueTotal = prettyBytes(bounded);
    guard = 0;
    while (trueTotal > maxBytes && guard++ < 1000) {
      let pick = -1;
      let pickSize = 0;
      sizes.forEach((info, i) => {
        if (info !== null && info.bytes > pickSize) {
          pick = i;
          pickSize = info.bytes;
        }
      });
      if (pick === -1 || pickSize <= TRUNCATED_MARKER.length + 16) break;
      const step = bounded.results[pick] as RunStepResult;
      shortenField(step);
      sizes[pick] = prettyInfo(fieldOf(step));
      trueTotal = prettyBytes(bounded);
    }
  }
  return bounded;
}

/** Page metadata as read out of the page by `extract_metadata`, before the
 * per-field caps and JSON-LD parsing are applied in Node. */
export interface RawMetadata {
  url: string;
  title: string;
  description?: string | null;
  canonical?: string | null;
  lang?: string | null;
  charset?: string | null;
  robots?: string | null;
  openGraph?: Record<string, string>;
  twitter?: Record<string, string>;
  /** Pair form of the OG/Twitter maps as collected in-page (pairs
   * survive evaluate serialization for keys like "__proto__" that
   * object properties do not). When present, shaping prefers these. */
  openGraphEntries?: readonly (readonly [string, string])[];
  twitterEntries?: readonly (readonly [string, string])[];
  jsonLdBlocks: string[];
  feeds: { href?: string | null; type?: string | null; title?: string | null }[];
  icons: string[];
  headings: { level: number; text: string }[];
}

export interface PageMetadata {
  url: string;
  title: string;
  description: string | null;
  canonical: string | null;
  lang: string | null;
  charset: string | null;
  robots: string | null;
  openGraph: Record<string, string>;
  twitter: Record<string, string>;
  jsonLd: unknown[];
  jsonLdErrors: number;
  feeds: { href: string; type: string; title: string }[];
  icons: string[];
  headings: { level: number; text: string }[];
}

const MAX_METADATA_STRING = 500;
const MAX_JSONLD_BLOCKS = 20;
const MAX_JSONLD_TOTAL_BYTES = 65536;
const MAX_METADATA_ENTRIES = 50;
const MAX_METADATA_LIST = 20;

function truncateMetadataString(value: string | null | undefined): string | null {
  return value ? truncateChars(value, MAX_METADATA_STRING) : null;
}

/** Assign as an OWN property even for "__proto__", where plain assignment
 * would hit the inherited setter and silently drop the entry. */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}

function shapeMetadataMap(map: Record<string, string>): Record<string, string> {
  const shaped: Record<string, string> = {};
  for (const [key, value] of Object.entries(map).slice(0, MAX_METADATA_ENTRIES)) {
    setOwn(shaped, truncateChars(key, 100), truncateChars(value, MAX_METADATA_STRING));
  }
  return shaped;
}

/** Recursively cap every string (and object key) inside a parsed JSON-LD
 * value at the same per-string limit as the other metadata fields; the
 * total-size budget in shapeMetadata bounds the aggregate. Own-property
 * assignment throughout, so a "__proto__" key survives. */
function capJsonLdValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return truncateChars(value, MAX_METADATA_STRING);
  if (depth > 64) return "[...]";
  if (Array.isArray(value)) return value.map((item) => capJsonLdValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      setOwn(out, truncateChars(key, MAX_METADATA_STRING), capJsonLdValue(item, depth + 1));
    }
    return out;
  }
  return value;
}

/**
 * Shape raw in-page metadata into its returned form: every string capped
 * at 500 chars, lists explicitly bounded (20 feeds/icons/JSON-LD blocks,
 * 50 headings, 50 OG/Twitter keys), and JSON-LD blocks parsed here so an
 * invalid block is counted in `jsonLdErrors` instead of thrown. Parsed
 * JSON-LD is bounded in total serialized size; adding one more block that
 * would bust the budget stops the collection.
 */
export function shapeMetadata(raw: RawMetadata): PageMetadata {
  const jsonLd: unknown[] = [];
  let jsonLdErrors = 0;
  let jsonLdBytes = 0;
  for (const block of raw.jsonLdBlocks.slice(0, MAX_JSONLD_BLOCKS)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch {
      jsonLdErrors++;
      continue;
    }
    // The total budget is measured on the block AS PARSED, before the
    // per-string cap below shrinks it: an oversized block stops the
    // collection rather than squeezing in at 500 chars.
    const size = new TextEncoder().encode(JSON.stringify(parsed) ?? "").length;
    if (jsonLdBytes + size > MAX_JSONLD_TOTAL_BYTES) break;
    jsonLdBytes += size;
    jsonLd.push(capJsonLdValue(parsed, 0));
  }
  return {
    url: truncateChars(raw.url, MAX_METADATA_STRING),
    title: truncateChars(raw.title, MAX_METADATA_STRING),
    description: truncateMetadataString(raw.description),
    canonical: truncateMetadataString(raw.canonical),
    lang: truncateMetadataString(raw.lang),
    charset: truncateMetadataString(raw.charset),
    robots: truncateMetadataString(raw.robots),
    openGraph: shapeMetadataMap(
      raw.openGraphEntries !== undefined ? Object.fromEntries(raw.openGraphEntries) : (raw.openGraph ?? {})
    ),
    twitter: shapeMetadataMap(
      raw.twitterEntries !== undefined ? Object.fromEntries(raw.twitterEntries) : (raw.twitter ?? {})
    ),
    jsonLd,
    jsonLdErrors,
    feeds: raw.feeds.slice(0, MAX_METADATA_LIST).map((feed) => ({
      href: truncateChars(feed.href ?? "", MAX_METADATA_STRING),
      type: truncateChars(feed.type ?? "", MAX_METADATA_STRING),
      title: truncateChars(feed.title ?? "", MAX_METADATA_STRING),
    })),
    icons: raw.icons.slice(0, MAX_METADATA_LIST).map((icon) => truncateChars(icon, MAX_METADATA_STRING)),
    headings: raw.headings.slice(0, 50).map((heading) => ({
      level: Math.min(6, Math.max(1, Math.round(heading.level) || 1)),
      text: truncateChars(heading.text.replace(/\s+/g, " ").trim(), MAX_METADATA_STRING),
    })),
  };
}

/** One table as read out of the page by `extract_table`, before the
 * per-cell caps are applied. `totalRows` counts body rows on the page
 * (header excluded), which may exceed the rows read back here. */
export interface RawTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  /** The in-page reader stopped expanding early (column/cell/char
   * budget) — the width it returned may already be cut. */
  truncated?: boolean;
}

export interface ShapedTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

/** Most columns `shapeTable` keeps (mirrored by the in-page reader's
 * expansion budget in browser.ts, which stops before huge widths ever
 * cross back to Node). */
export const MAX_TABLE_COLUMNS = 100;

/** Slice each row to `maxRows` and every row/header to
 * MAX_TABLE_COLUMNS columns BEFORE normalizing any cell (a 20,000-column
 * expanded row must not cost 20,000 normalize passes), then normalize
 * (whitespace collapsed, capped at 500 chars). */
export function shapeTable(raw: RawTable, maxRows: number): ShapedTable {
  const width = Math.max(raw.headers.length, ...raw.rows.map((row) => row.length), 0);
  const rows = raw.rows
    .slice(0, maxRows)
    .map((row) => row.slice(0, MAX_TABLE_COLUMNS).map((cell) => normalizeElementText(cell)));
  return {
    headers: raw.headers.slice(0, MAX_TABLE_COLUMNS).map((cell) => normalizeElementText(cell)),
    rows,
    totalRows: raw.totalRows,
    truncated: raw.truncated === true || raw.totalRows > rows.length || width > MAX_TABLE_COLUMNS,
  };
}

function csvField(field: string): string {
  // Formula injection: a page-controlled cell beginning (after leading
  // whitespace) with = + - or @ becomes a spreadsheet formula when the CSV
  // is opened in a spreadsheet app. Prefix it with a quote so it stays
  // inert text. RFC 4180: quote a field containing a comma, quote or line
  // break, and double any embedded quotes.
  const safe = /^[=+\-@]/.test(field.trimStart()) ? `'${field}` : field;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Render a shaped table as CSV (RFC 4180 quoting, CRLF line endings).
 * Every row (and the header, when present) is padded to the widest row's
 * width, as renderMarkdown does, so the output is rectangular. The header
 * row is included when the table has one. */
export function renderCsv(table: { headers: string[]; rows: string[][] }): string {
  const width = Math.max(table.headers.length, ...table.rows.map((row) => row.length), 0);
  const pad = (row: string[]): string[] => [...row, ...Array<string>(width - row.length).fill("")].slice(0, width);
  const lines = [...(table.headers.length > 0 ? [pad(table.headers)] : []), ...table.rows.map(pad)];
  return lines.map((row) => row.map(csvField).join(",")).join("\r\n");
}

function markdownCell(cell: string): string {
  // A literal pipe would split the cell; a newline would split the row.
  return cell.replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

/** Render a shaped table as a Markdown table. A table without a header
 * row gets an empty header row (still a valid Markdown table) sized to
 * its widest row. */
export function renderMarkdown(table: { headers: string[]; rows: string[][] }): string {
  const cols = Math.max(table.headers.length, ...table.rows.map((row) => row.length), 0);
  if (cols === 0) return "";
  const pad = (row: string[]) => [...row, ...Array<string>(cols - row.length).fill("")].slice(0, cols);
  const line = (row: string[]) => `| ${pad(row).map(markdownCell).join(" | ")} |`;
  const separator = `| ${Array<string>(cols).fill("---").join(" | ")} |`;
  return [line(table.headers), separator, ...table.rows.map(line)].join("\n");
}

/** Shape one raw element (read in the page) into its returned form. */
export function shapeQueriedElement(raw: QueriedElementRaw, index: number): QueriedElement {
  const attributes: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw.attributes)) {
    setOwn(attributes, name, truncateChars(value, 1024));
  }
  const element: QueriedElement = {
    index,
    tag: truncateChars(raw.tag, 64),
    text: normalizeElementText(raw.text),
    visible: raw.visible,
    attributes,
  };
  if (raw.href !== undefined) element.href = truncateChars(raw.href, 4096);
  if (raw.src !== undefined) element.src = truncateChars(raw.src, 4096);
  return element;
}

// --- request rules ----------------------------------------------------------

/** How a request rule disposes of a matching request. */
export type RequestRuleAction = "block" | "mock" | "modify";

/** Session-wide cap on request rules. */
export const MAX_REQUEST_RULES = 50;

/** One `add_request_rule` call, before normalization. */
export interface RequestRuleInput {
  urlPattern: string;
  resourceTypes?: string[];
  action: RequestRuleAction;
  status?: number;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
  removeHeaders?: string[];
}

/** A request rule as stored (mock defaults materialized). */
export interface StoredRequestRule {
  urlPattern: string;
  resourceTypes?: string[];
  action: RequestRuleAction;
  status?: number;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
  removeHeaders?: string[];
}

/** An HTTP header name token (RFC 9110 `token`). */
export const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isHttpToken(value: string): boolean {
  return HTTP_TOKEN_RE.test(value);
}

// The characters Playwright escapes when turning a glob into a RegExp.
const GLOB_ESCAPED = new Set(["$", "^", "+", ".", "*", "(", ")", "|", "\\", "?", "{", "}", "[", "]"]);

/**
 * A glob in Playwright's URL-glob syntax (`*` = any run except `/`, `**` =
 * any run including `/`, `{a,b}` = alternation, `\` escapes) as an anchored
 * RegExp source — the same conversion Playwright applies to the patterns
 * `context.route()` accepts, replicated so a pattern can be validated (and a
 * bad one rejected with a clear error) before it is registered. Throws on an
 * unmatched or nested `{...}` group.
 */
/** Most `*` runs a glob may contain before it is rejected: Playwright
 * compiles globs to RegExps whose repeated `(.*)` segments backtrack
 * combinatorially over a long run of matching characters, and a glob
 * has no legitimate need for many star segments. */
export const MAX_GLOB_STAR_RUNS = 4;

export function globToRegexPattern(glob: string): string {
  const tokens: string[] = ["^"];
  let inGroup = false;
  let starRuns = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "\\" && i + 1 < glob.length) {
      const char = glob[++i];
      tokens.push(GLOB_ESCAPED.has(char) ? `\\${char}` : char);
      continue;
    }
    if (c === "*") {
      starRuns++;
      if (starRuns > MAX_GLOB_STAR_RUNS) {
        throw new Error(
          `Invalid glob pattern ${JSON.stringify(glob)}: too many '*' segments (max ${MAX_GLOB_STAR_RUNS}) — repeated wildcards can backtrack catastrophically when matched`
        );
      }
      const charBefore = glob[i - 1];
      let starCount = 1;
      while (glob[i + 1] === "*") {
        starCount++;
        i++;
      }
      if (starCount > 1) {
        if (glob[i + 1] === "/") {
          tokens.push(charBefore === "/" ? "((.+/)|)" : "(.*/)");
          i++;
        } else {
          tokens.push("(.*)");
        }
      } else {
        tokens.push("([^/]*)");
      }
      continue;
    }
    switch (c) {
      case "{":
        if (inGroup) throw new Error(`Invalid glob pattern ${JSON.stringify(glob)}: nested '{' is not supported`);
        inGroup = true;
        tokens.push("(");
        break;
      case "}":
        if (!inGroup) throw new Error(`Invalid glob pattern ${JSON.stringify(glob)}: unmatched '}'`);
        inGroup = false;
        tokens.push(")");
        break;
      case ",":
        tokens.push(inGroup ? "|" : "\\,");
        break;
      default:
        tokens.push(GLOB_ESCAPED.has(c) ? `\\${c}` : c);
    }
  }
  if (inGroup) throw new Error(`Invalid glob pattern ${JSON.stringify(glob)}: unmatched '{'`);
  tokens.push("$");
  return tokens.join("");
}

/** A parsed `urlPattern`: the match value handed to `context.route()` (a
 * glob string is passed through unchanged, so Playwright itself applies its
 * documented semantics; a regex is compiled here, the `g` and `y` flags
 * dropped because a reused stateful RegExp would make matching
 * position-dependent: `test()` after a match starts at `lastIndex`, so a
 * sticky pattern would match only the first URL it ever saw). */
export interface ParsedUrlPattern {
  kind: "glob" | "regex";
  match: string | RegExp;
}

const REGEX_FLAG_RE = /^[imsuy]*$/;
const BRACE_QUANTIFIER_RE = /^\{\d+(?:,\d*)?\}/;

/** Reject quantified groups that can backtrack catastrophically: a group
 * carrying a quantifier (`*`, `+`, `?`, `{m,n}`) whose body contains an
 * alternation or a quantifier of its own — `(a|aa)+`, `(a+){2,}`,
 * `((a)+)+`, `([a-z]+)+` — all partition an ambiguous run exponentially
 * in a backtracking engine, and JS RegExp has no match timeout. The scan
 * tracks group nesting (escapes and character classes are literal, and
 * the `?` of `(?:`/`(?=`/`(?<name>` is syntax, not a quantifier): a `|`
 * or quantifier marks every enclosing group, so a quantified outer
 * group is rejected for ambiguity anywhere inside it. Unquantified
 * groups and quantified groups over plain literals stay allowed. This
 * is a heuristic over known catastrophic shapes, NOT a proof of safety
 * for arbitrary patterns (see docs/threat-model.md). */
function assertNoCatastrophicQuantifiedGroup(pattern: string, body: string): void {
  interface GroupFrame {
    hasAlternation: boolean;
    hasQuantifier: boolean;
  }
  const stack: GroupFrame[] = [];
  let inClass = false;
  const mark = (field: "hasAlternation" | "hasQuantifier"): void => {
    for (const frame of stack) frame[field] = true;
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (ch === "\\") {
      i++; // the escaped char is literal (or a class escape like \d): no marking
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasAlternation: false, hasQuantifier: false });
      // `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>` — consume the
      // syntax `?` (and a lookbehind/name up to its close) unmarked.
      if (body[i + 1] === "?") {
        i++;
        // Only a NAMED group `(?<name>` is terminated by `>`: scanning for
        // it after a lookbehind `(?<=`/`(?<!` would consume the rest of the
        // pattern unchecked (the catastrophic group after it would never be
        // scanned). Lookarounds consume just the operator; their contents
        // are scanned normally and the frame pops at the matching `)`.
        if (body[i + 1] === "<" && body[i + 2] !== "=" && body[i + 2] !== "!") {
          let j = i + 2;
          while (j < body.length && body[j] !== ">") j++;
          i = j;
        }
      }
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (frame === undefined) continue; // unbalanced: the RegExp constructor reports it
      const next = body[i + 1];
      const quantified =
        next === "*" || next === "+" || next === "?" || (next === "{" && BRACE_QUANTIFIER_RE.test(body.slice(i + 1)));
      if (quantified && (frame.hasAlternation || frame.hasQuantifier)) {
        throw new Error(
          `Invalid regex urlPattern ${JSON.stringify(pattern)}: a quantified group containing ` +
            `${frame.hasAlternation ? "alternation" : "a quantifier"} can backtrack catastrophically — simplify the pattern`
        );
      }
      continue;
    }
    if (ch === "|") {
      mark("hasAlternation");
    } else if (ch === "*" || ch === "+" || ch === "?") {
      mark("hasQuantifier");
    } else if (ch === "{") {
      const brace = BRACE_QUANTIFIER_RE.exec(body.slice(i));
      if (brace !== null) {
        mark("hasQuantifier");
        i += brace[0].length - 1;
      }
    }
  }
}

export function parseUrlPattern(pattern: string): ParsedUrlPattern {
  if (!pattern.startsWith("/")) {
    globToRegexPattern(pattern); // validate now; Playwright compiles it again at registration
    return { kind: "glob", match: pattern };
  }
  const lastSlash = pattern.lastIndexOf("/");
  if (lastSlash <= 0) {
    throw new Error(`Invalid regex urlPattern ${JSON.stringify(pattern)}: expected /.../flags with a closing '/'`);
  }
  const body = pattern.slice(1, lastSlash);
  const rawFlags = pattern.slice(lastSlash + 1);
  const flags = rawFlags.replace(/[gy]/g, "");
  if (!REGEX_FLAG_RE.test(flags) || new Set(flags).size !== flags.length) {
    throw new Error(
      `Invalid regex urlPattern ${JSON.stringify(pattern)}: unsupported flags ${JSON.stringify(rawFlags)} (allowed: i, m, s, u; g and y are accepted and ignored)`
    );
  }
  if (body.length > 2000) {
    throw new Error(
      `Invalid regex urlPattern ${JSON.stringify(pattern)}: pattern body is ${body.length} characters (max 2000)`
    );
  }
  assertNoCatastrophicQuantifiedGroup(pattern, body);
  try {
    return { kind: "regex", match: new RegExp(body, flags) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid regex urlPattern ${JSON.stringify(pattern)}: ${detail}`, { cause: err });
  }
}

/** Validate caller-supplied header overrides — shared by request rules and
 * `replay_request`, so both enforce the same Host/Cookie restrictions. */
export function validateRuleHeaders(
  headers: Record<string, string> | undefined,
  removeHeaders: string[] | undefined,
  allowCookies: boolean
): void {
  if (headers !== undefined && Object.keys(headers).length > 50) {
    throw new Error("`headers` has more than 50 entries (max 50)");
  }
  const checkName = (name: string, field: string): void => {
    if (!isHttpToken(name)) {
      throw new Error(`\`${field}\` name ${JSON.stringify(name)} is not a valid HTTP header name`);
    }
    const lower = name.toLowerCase();
    // Host decides where the request goes and Cookie carries the session
    // secret the cookie gate exists to hide; a rule may not rewrite either
    // (Cookie only when the gate is on is the caller's own secret to set).
    if (lower === "host") {
      throw new Error(`\`${field}\` may not modify the Host header`);
    }
    if (lower === "cookie" && !allowCookies) {
      throw new Error(
        `\`${field}\` may not modify the Cookie header while ALLOW_COOKIES is off (it carries session secrets)`
      );
    }
    // Set-Cookie rides the same gate for every action and caller (rules
    // and replay share this validator): with ALLOW_COOKIES off, a mock
    // rule would send it as a RESPONSE header and plant a cookie for the
    // mocked origin — the cross-origin cookie planting the gate withholds
    // from set_cookies — and a uniform rule keeps the gate unconditional.
    if (lower === "set-cookie" && !allowCookies) {
      throw new Error(
        `\`${field}\` may not use the Set-Cookie header while ALLOW_COOKIES is off (a mock rule would send it as a response header and plant cookies)`
      );
    }
  };
  for (const [name, value] of Object.entries(headers ?? {})) {
    checkName(name, "headers");
    if (value.length > 4096) {
      throw new Error(`\`headers\` value for ${JSON.stringify(name)} is ${value.length} characters (max 4096)`);
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`\`headers\` value for ${JSON.stringify(name)} must not contain CR or LF`);
    }
  }
  if (removeHeaders !== undefined && removeHeaders.length > 50) {
    throw new Error("`removeHeaders` has more than 50 entries (max 50)");
  }
  for (const name of removeHeaders ?? []) checkName(name, "removeHeaders");
}

/**
 * Validate one `add_request_rule` input and return it as stored: mock rules
 * get their defaults materialized (status 200,
 * `text/plain; charset=utf-8`, empty body), and fields that do not apply to
 * the action are rejected rather than silently ignored. The URL pattern is
 * compiled here so a bad glob/regex fails the call before anything is
 * registered.
 */
export function validateRequestRule(input: RequestRuleInput, opts: { allowCookies: boolean }): StoredRequestRule {
  parseUrlPattern(input.urlPattern);
  validateRuleHeaders(input.headers, input.removeHeaders, opts.allowCookies);
  if (input.resourceTypes !== undefined && input.resourceTypes.length > 20) {
    throw new Error("`resourceTypes` has more than 20 entries (max 20)");
  }
  if (input.resourceTypes !== undefined && input.resourceTypes.length === 0) {
    // An empty list would silently never apply to any request; omitting
    // the field is the spelling for "all resource types".
    throw new Error("`resourceTypes` must not be empty — omit it to apply to every resource type");
  }
  if (
    input.contentType !== undefined &&
    (input.contentType.trim() === "" || input.contentType.length > 255 || /[\r\n]/.test(input.contentType))
  ) {
    throw new Error("`contentType` must be a non-empty value of at most 255 characters without CR or LF");
  }
  const stored: StoredRequestRule = { urlPattern: input.urlPattern, action: input.action };
  if (input.resourceTypes !== undefined) {
    // Normalize to the lowercase spellings Playwright reports (and map the
    // long-form aliases), rejecting anything else: a stored-but-never-
    // matching spelling (`XMLHttpRequest`, `Document`) would silently
    // disable a block/mock rule. Duplicates collapse after mapping.
    // Exactly the spellings Playwright's Chromium mapping can produce:
    // beacons report as "ping", preflights as "other" and subframe
    // documents as "document", so beacon/preflight/iframe/object are
    // deliberately absent — accepting them stored rules that never fire.
    const VALID_RESOURCE_TYPES = new Set([
      "document",
      "stylesheet",
      "image",
      "media",
      "font",
      "script",
      "texttrack",
      "xhr",
      "fetch",
      "eventsource",
      "websocket",
      "manifest",
      "ping",
      "cspreport",
      "other",
    ]);
    const normalized: string[] = [];
    for (const rawType of input.resourceTypes) {
      let value = rawType.trim().toLowerCase();
      if (value === "xmlhttprequest") value = "xhr";
      else if (value === "cspviolationreport") value = "cspreport";
      if (!VALID_RESOURCE_TYPES.has(value)) {
        throw new Error(
          `\`resourceTypes\` has unknown resource type ${JSON.stringify(truncateChars(rawType, 50))} — ` +
            `valid values are: ${[...VALID_RESOURCE_TYPES].join(", ")} (case-insensitive)`
        );
      }
      if (!normalized.includes(value)) normalized.push(value);
    }
    stored.resourceTypes = normalized;
  }
  const rejectFields = (fields: [string, unknown][], appliesTo: string): void => {
    const present = fields.filter(([, value]) => value !== undefined).map(([name]) => `\`${name}\``);
    if (present.length > 0) {
      throw new Error(
        `${present.join(", ")} ${present.length > 1 ? "apply" : "applies"} only to ${appliesTo} rules, not "${input.action}"`
      );
    }
  };
  if (input.action === "block") {
    // Per-field groups: status/contentType/body are mock-only, headers is
    // mock-or-modify, removeHeaders is modify-only — naming the group that
    // actually accepts each field keeps the error actionable on retry.
    rejectFields(
      [
        ["status", input.status],
        ["contentType", input.contentType],
        ["body", input.body],
      ],
      "mock"
    );
    rejectFields([["headers", input.headers]], "mock or modify");
    rejectFields([["removeHeaders", input.removeHeaders]], "modify");
  } else if (input.action === "mock") {
    rejectFields([["removeHeaders", input.removeHeaders]], "modify");
    stored.status = input.status ?? 200;
    // A lone `content-type` mock HEADER is honoured as the content type
    // when `contentType` is unset (last spelling wins); either way it is
    // removed from the stored headers, which are fulfilled alongside the
    // explicit contentType — echoing it back would advertise a header the
    // response never carries. With an explicit `contentType`, that field
    // wins and the header is dropped.
    let headerContentType: string | undefined;
    const mockHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      if (name.toLowerCase() === "content-type") {
        headerContentType = value;
        continue;
      }
      for (const existing of Object.keys(mockHeaders)) {
        if (existing.toLowerCase() === name.toLowerCase()) delete mockHeaders[existing];
      }
      mockHeaders[name] = value;
    }
    if (input.contentType === undefined && headerContentType !== undefined) {
      if (headerContentType.trim() === "" || headerContentType.length > 255 || /[\r\n]/.test(headerContentType)) {
        throw new Error("`contentType` must be a non-empty value of at most 255 characters without CR or LF");
      }
      stored.contentType = headerContentType;
    } else {
      stored.contentType = input.contentType ?? "text/plain; charset=utf-8";
    }
    stored.body = input.body ?? "";
    if (input.headers !== undefined) stored.headers = mockHeaders;
  } else {
    rejectFields(
      [
        ["status", input.status],
        ["contentType", input.contentType],
        ["body", input.body],
      ],
      "mock"
    );
    if (input.headers !== undefined) stored.headers = { ...input.headers };
    if (input.removeHeaders !== undefined) stored.removeHeaders = [...input.removeHeaders];
  }
  return stored;
}

/** True when a rule applies to a request of this resource type (no
 * `resourceTypes` on the rule = every type). */
export function requestRuleApplies(rule: StoredRequestRule, resourceType: string): boolean {
  return rule.resourceTypes === undefined || rule.resourceTypes.includes(resourceType);
}

// --- HAR export ---------------------------------------------------------------

/** The slice of a traffic entry `buildHar` reads, plus the response body
 * text when the caller managed to read one (`export_har` with
 * `includeBodies`) — `TrafficEntry` plus `bodyText` satisfies this
 * structurally. */
export interface HarEntryLike {
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  /** True when `postData` was cut down at capture time (marker included):
   * the stored text is not the body that was sent, so HAR omits it rather
   * than exporting the truncated form as if complete. */
  postBodyTruncated?: boolean;
  /** True when `url` was cut down at capture time: its query string cannot
   * be parsed reliably, so HAR emits an empty queryString for it. */
  urlTruncated?: boolean;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  sizeBytes?: number;
  /** Encoded (wire) size, when known separately from the decoded body
   * length — see toHarEntry. */
  encodedSizeBytes?: number;
  /** Decoded (post-decompression) size, when known. */
  decodedSizeBytes?: number;
  timingMs?: number;
  startedAt: number;
  finishedAt?: number;
  bodyText?: string;
}

export interface HarHeader {
  name: string;
  value: string;
}

export interface HarEntry {
  pageref: string;
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    headers: HarHeader[];
    queryString: HarHeader[];
    postData?: { mimeType: string; text: string };
    headersSize: number;
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    headers: HarHeader[];
    content: { size: number; mimeType: string; text?: string };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: { blocked: number; dns: number; connect: number; send: number; wait: number; receive: number };
}

export interface HarLog {
  log: {
    version: string;
    creator: { name: string; version: string };
    pages: { startedDateTime: string; id: string; title: string; pageTimings: Record<string, never> }[];
    entries: HarEntry[];
    comment?: string;
  };
}

function harHeaders(headers: Record<string, string> | undefined): HarHeader[] {
  return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }));
}

function harHeaderValue(headers: Record<string, string> | undefined, lowerName: string): string {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === lowerName) return value;
  }
  return "";
}

function toHarEntry(entry: HarEntryLike, includeBodies: boolean): HarEntry {
  let queryString: HarHeader[] = [];
  if (!entry.urlTruncated) {
    try {
      queryString = [...new URL(entry.url).searchParams.entries()].map(([name, value]) => ({ name, value }));
    } catch {
      /* an unparseable URL has no reliable query part: keep [] */
    }
  }
  const elapsed =
    entry.finishedAt !== undefined && entry.finishedAt >= entry.startedAt ? entry.finishedAt - entry.startedAt : 0;
  const time = Math.max(0, Math.round(entry.timingMs ?? elapsed));
  const started = new Date(entry.startedAt);
  const startedDateTime = Number.isNaN(started.getTime()) ? new Date(0).toISOString() : started.toISOString();
  // content.size is the DECODED content size and response.bodySize the
  // ENCODED (wire) size; capture knows the two separately only sometimes
  // (content-length ⇒ encoded; a body read ⇒ decoded). Prefer the explicit
  // fields, then the embedded text's own length for content.size, then the
  // legacy single `sizeBytes` for either. Unknown bodySize is -1, per HAR.
  const content: HarEntry["response"]["content"] = {
    size:
      entry.decodedSizeBytes ??
      (includeBodies && entry.bodyText !== undefined
        ? Buffer.byteLength(entry.bodyText, "utf8")
        : (entry.sizeBytes ?? 0)),
    mimeType: entry.mimeType ?? harHeaderValue(entry.responseHeaders, "content-type"),
  };
  if (includeBodies && entry.bodyText !== undefined) content.text = entry.bodyText;
  return {
    pageref: "page_1",
    startedDateTime,
    time,
    request: {
      method: entry.method,
      url: entry.url,
      httpVersion: "HTTP/1.1",
      headers: harHeaders(entry.requestHeaders),
      queryString,
      ...(entry.postData !== undefined && entry.postBodyTruncated !== true
        ? { postData: { mimeType: harHeaderValue(entry.requestHeaders, "content-type"), text: entry.postData } }
        : {}),
      headersSize: -1,
      bodySize:
        entry.postData !== undefined && entry.postBodyTruncated !== true
          ? Buffer.byteLength(entry.postData, "utf8")
          : 0,
    },
    response: {
      status: entry.status ?? 0,
      statusText: entry.statusText ?? "",
      httpVersion: "HTTP/1.1",
      headers: harHeaders(entry.responseHeaders),
      content,
      redirectURL: harHeaderValue(entry.responseHeaders, "location"),
      headersSize: -1,
      bodySize: entry.encodedSizeBytes ?? (entry.decodedSizeBytes !== undefined ? -1 : (entry.sizeBytes ?? -1)),
    },
    cache: {},
    // Only the total is known; every phase of it is unknown, hence -1.
    timings: { blocked: -1, dns: -1, connect: -1, send: -1, wait: -1, receive: -1 },
  };
}

/**
 * Build a HAR 1.2 log from captured traffic entries. The result is bounded
 * to `maxBytes` of pretty-printed JSON by dropping the OLDEST entries first
 * and recording how many were dropped in `log.comment` — the document stays
 * valid JSON throughout, unlike a byte-truncated string. `bodyText` on an
 * entry lands in `response.content.text` only when `includeBodies` is set
 * (the caller decides which bodies are text-like and still readable).
 */
export function buildHar(
  entries: HarEntryLike[],
  opts: { version: string; includeBodies: boolean; maxBytes: number; pageTitle?: string }
): HarLog {
  const harEntries = entries.map((entry) => toHarEntry(entry, opts.includeBodies));
  // One page object always (even for an empty export), started at the
  // first entry's moment — or the epoch when there are no entries.
  const page = {
    startedDateTime: harEntries[0]?.startedDateTime ?? new Date(0).toISOString(),
    id: "page_1",
    title: opts.pageTitle ?? "",
    pageTimings: {},
  };
  const makeLog = (kept: HarEntry[], dropped: number): HarLog["log"] => ({
    version: "1.2",
    creator: { name: "mcp-browser", version: opts.version },
    pages: [page],
    entries: kept,
    ...(dropped > 0
      ? {
          comment: `Dropped ${dropped} oldest traffic ${dropped === 1 ? "entry" : "entries"} to fit within ${opts.maxBytes} bytes (MAX_RESPONSE_BYTES)`,
        }
      : {}),
  });
  const fits = (dropped: number): boolean =>
    // Measure the WRAPPED {log} document the caller serializes, not the
    // bare inner log: pretty-printing one level deeper indents every line.
    Buffer.byteLength(JSON.stringify({ log: makeLog(harEntries.slice(dropped), dropped) }, null, 2), "utf8") <=
    opts.maxBytes;
  // Size accounting without re-serializing the whole document per probe:
  // each entry is pretty-serialized ONCE here; its contribution to the
  // wrapped document is that text with every line indented 6 spaces
  // (the `log.entries[]` depth). The empty-entries document overhead
  // (skeleton + page + comment for a given drop count) is measured per
  // probe — it is small. Estimated totals are then VERIFIED against a
  // real serialization at the chosen drop count (and corrected by
  // dropping further entries if the estimate was off), so the cap holds
  // exactly regardless of the estimate's arithmetic.
  const entryContributions = harEntries.map((entry) => {
    const text = JSON.stringify(entry, null, 2);
    return Buffer.byteLength(text, "utf8") + 6 * text.split("\n").length;
  });
  const suffixBytes = new Array<number>(harEntries.length + 1).fill(0);
  for (let i = harEntries.length - 1; i >= 0; i--) {
    suffixBytes[i] = (suffixBytes[i + 1] as number) + (entryContributions[i] as number);
  }
  const estimatedBytes = (dropped: number): number => {
    const kept = harEntries.length - dropped;
    const overhead = Buffer.byteLength(JSON.stringify({ log: makeLog([], dropped) }, null, 2), "utf8");
    if (kept <= 0) return overhead;
    // Empty `[]` becomes `[\n<entries>\n    ]`: +6 net bytes around the
    // joined entries, plus ",\n" separators between them.
    return overhead + 6 + (suffixBytes[dropped] as number) + (kept - 1) * 2;
  };
  // Binary-search the smallest drop count whose ESTIMATE fits (sizes
  // shrink monotonically as entries drop), each candidate measured WITH
  // its log.comment included via the overhead term.
  let dropped = 0;
  if (harEntries.length > 0 && estimatedBytes(0) > opts.maxBytes) {
    let lo = 1;
    let hi = harEntries.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (estimatedBytes(mid) <= opts.maxBytes) hi = mid;
      else lo = mid + 1;
    }
    dropped = lo;
  }
  // Even the empty-entries skeleton can bust a small cap (a 1024-byte
  // page title under MAX_RESPONSE_BYTES=1024): shrink the title until
  // the skeleton fits, rather than returning an over-cap document.
  while (dropped >= harEntries.length && page.title.length > 0 && estimatedBytes(dropped) > opts.maxBytes) {
    page.title = page.title.slice(0, Math.floor(page.title.length / 2));
  }
  // Verify with the real serialization; drop further (oldest-first, as
  // before) until it truly fits. The estimate is exact for well-formed
  // entries, so this is a belt-and-braces correction, not the search.
  while (dropped < harEntries.length && !fits(dropped)) dropped++;
  while (page.title.length > 0 && !fits(dropped)) {
    page.title = page.title.slice(0, Math.floor(page.title.length / 2));
  }
  return { log: makeLog(harEntries.slice(dropped), dropped) };
}

// --- network conditions -------------------------------------------------------

export type NetworkPreset = "slow-3g" | "fast-3g" | "4g" | "offline" | "none";

/** Per-tab network/CPU throttling now in force. Throughput is in kbps;
 * `null` means unlimited. */
export interface NetworkConditionsState {
  offline: boolean;
  latencyMs: number;
  downloadKbps: number | null;
  uploadKbps: number | null;
  cpuSlowdown: number | null;
}

/** One `set_network_conditions` call. */
export interface NetworkConditionsPatch extends Partial<NetworkConditionsState> {
  preset?: NetworkPreset;
}

export const DEFAULT_NETWORK_CONDITIONS: NetworkConditionsState = {
  offline: false,
  latencyMs: 0,
  downloadKbps: null,
  uploadKbps: null,
  cpuSlowdown: null,
};

/** DevTools-style throttling presets (throughput in kbps). `none` is not
 * here: it resets to DEFAULT_NETWORK_CONDITIONS. */
export const NETWORK_PRESETS: Record<Exclude<NetworkPreset, "none">, Omit<NetworkConditionsState, "cpuSlowdown">> = {
  "slow-3g": { offline: false, latencyMs: 400, downloadKbps: 400, uploadKbps: 160 },
  "fast-3g": { offline: false, latencyMs: 150, downloadKbps: 1500, uploadKbps: 750 },
  "4g": { offline: false, latencyMs: 20, downloadKbps: 4000, uploadKbps: 3000 },
  offline: { offline: true, latencyMs: 0, downloadKbps: null, uploadKbps: null },
};

/** True when a patch asks for anything at all — a field, or a preset. */
export function hasNetworkPatch(patch: NetworkConditionsPatch): boolean {
  return (
    patch.preset !== undefined ||
    patch.offline !== undefined ||
    patch.latencyMs !== undefined ||
    patch.downloadKbps !== undefined ||
    patch.uploadKbps !== undefined ||
    patch.cpuSlowdown !== undefined
  );
}

const NETWORK_PRESET_FIELDS = ["offline", "latencyMs", "downloadKbps", "uploadKbps"] as const;

/**
 * The conditions after applying `patch` to `current`. A preset replaces the
 * network fields wholesale (`none` clears the network fields and any
 * previously-set CPU throttling); an individual field replaces just itself,
 * leaving the rest in force. A preset combined with an individual network
 * field is rejected — which of the two would win would be a guess. CPU
 * slowdown is not a network field, so it may accompany a preset (including
 * `none`, where it applies on top of the cleared defaults) and otherwise
 * carries over from `current`.
 */
export function resolveNetworkConditions(
  current: NetworkConditionsState,
  patch: NetworkConditionsPatch
): NetworkConditionsState {
  if (patch.preset !== undefined) {
    const combined = NETWORK_PRESET_FIELDS.filter((field) => patch[field] !== undefined);
    if (combined.length > 0) {
      throw new Error(
        `\`preset\` cannot be combined with individual network field(s) (${combined.join(", ")}) — use one or the other`
      );
    }
    if (patch.preset === "none") {
      return {
        ...DEFAULT_NETWORK_CONDITIONS,
        ...(patch.cpuSlowdown !== undefined ? { cpuSlowdown: patch.cpuSlowdown } : {}),
      };
    }
    return {
      ...current,
      ...NETWORK_PRESETS[patch.preset],
      ...(patch.cpuSlowdown !== undefined ? { cpuSlowdown: patch.cpuSlowdown } : {}),
    };
  }
  return {
    ...current,
    ...(patch.offline !== undefined ? { offline: patch.offline } : {}),
    ...(patch.latencyMs !== undefined ? { latencyMs: patch.latencyMs } : {}),
    ...(patch.downloadKbps !== undefined ? { downloadKbps: patch.downloadKbps } : {}),
    ...(patch.uploadKbps !== undefined ? { uploadKbps: patch.uploadKbps } : {}),
    ...(patch.cpuSlowdown !== undefined ? { cpuSlowdown: patch.cpuSlowdown } : {}),
  };
}

export function isDefaultNetworkConditions(state: NetworkConditionsState): boolean {
  return (
    state.offline === DEFAULT_NETWORK_CONDITIONS.offline &&
    state.latencyMs === DEFAULT_NETWORK_CONDITIONS.latencyMs &&
    state.downloadKbps === DEFAULT_NETWORK_CONDITIONS.downloadKbps &&
    state.uploadKbps === DEFAULT_NETWORK_CONDITIONS.uploadKbps &&
    state.cpuSlowdown === DEFAULT_NETWORK_CONDITIONS.cpuSlowdown
  );
}

/** The CDP spelling of a conditions state: throughput in bytes/second
 * (-1 = unlimited, per the CDP protocol), latency in ms, and the CPU rate
 * (1 = unthrottled). */
export function toCdpNetworkConditions(state: NetworkConditionsState): {
  offline: boolean;
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
  cpuThrottlingRate: number;
} {
  const toBytesPerSecond = (kbps: number | null): number => (kbps === null ? -1 : Math.round((kbps * 1000) / 8));
  return {
    offline: state.offline,
    latency: state.latencyMs,
    downloadThroughput: toBytesPerSecond(state.downloadKbps),
    uploadThroughput: toBytesPerSecond(state.uploadKbps),
    cpuThrottlingRate: state.cpuSlowdown ?? 1,
  };
}

// --- web storage --------------------------------------------------------------

/** The origin a page URL's storage belongs to (its http(s) origin). Throws
 * for an opaque origin (about:blank, data:, file:) where Web Storage is
 * unavailable. */
export function storageOriginForUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(
      `Storage is unavailable on this page — ${JSON.stringify(truncateChars(rawUrl, 100))} is not a usable URL; navigate to an http(s) page first`
    );
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") {
    throw new Error(
      `Storage is unavailable on an opaque origin (${url.protocol}//...) — Web Storage needs an http(s) origin, so navigate to a page first`
    );
  }
  return url.origin;
}

/**
 * Shape raw storage entries for `get_storage`: at most 200 keys, values
 * capped at 4096 chars, the whole result bounded to `maxBytes` of JSON by
 * dropping trailing keys (the count of dropped keys is visible in `total`
 * vs the shown entries, and `truncated` says so). `total` is the number of
 * keys in the store (or, when one `key` was selected, 1 if it exists else
 * 0); a caller that capped what it read out of the page passes the store's
 * real count as `total`.
 */
/** Storage keys longer than this are dropped (never truncated into a
 * different key): a hostile origin can mint ~10k-char keys, which are
 * neither useful nor safe to echo back wholesale. */
const MAX_STORAGE_KEY_CHARS = 256;

export function shapeStorageEntries(
  entries: Record<string, string>,
  opts: { key?: string; maxBytes?: number; total?: number }
): { entries: Record<string, string>; total: number; truncated: boolean } {
  // hasOwn + setOwn: a "__proto__" (or "toString") storage key is data, not
  // the output record's prototype chain.
  const selected: Record<string, string> = {};
  if (opts.key !== undefined) {
    if (Object.hasOwn(entries, opts.key)) setOwn(selected, opts.key, entries[opts.key] as string);
  } else {
    for (const [key, value] of Object.entries(entries)) setOwn(selected, key, value);
  }
  const total = opts.total ?? (opts.key !== undefined ? Object.keys(selected).length : Object.keys(entries).length);
  const keys = Object.keys(selected).slice(0, 200);
  const shown: Record<string, string> = {};
  // Incremental byte accounting: each kept entry is encoded ONCE, and the
  // walk stops at the first entry that would bust the budget, so the kept
  // set is the longest fitting prefix without re-stringifying the whole
  // object per deletion.
  let runningBytes = 2; // "{}"
  // The tool layer pretty-prints (2-space JSON, entries nested two levels
  // in): each entry costs its compact form plus a 4-space indent and the
  // space after the colon, and the wrapper's origin/kind/total lines need
  // a fixed allowance well above the bare result skeleton.
  const STORAGE_RESULT_OVERHEAD_BYTES = 512;
  for (const key of keys) {
    if (key.length > MAX_STORAGE_KEY_CHARS) continue;
    const value = truncateChars(selected[key] as string, 4096);
    if (opts.maxBytes !== undefined) {
      const entryBytes =
        new TextEncoder().encode(JSON.stringify(key) + ": " + JSON.stringify(value)).length +
        4 +
        (runningBytes > 2 ? 1 : 0);
      if (runningBytes + entryBytes + STORAGE_RESULT_OVERHEAD_BYTES > opts.maxBytes) break;
      runningBytes += entryBytes;
    }
    setOwn(shown, key, value);
  }
  return { entries: shown, total, truncated: Object.keys(shown).length < total };
}

/** One cookie in a validated storage state (the shape
 * `BrowserContext.setStorageState` accepts). */
export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface StorageStateOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
}

export interface ParsedStorageState {
  cookies: StorageStateCookie[];
  origins: StorageStateOrigin[];
}

const MAX_STATE_COOKIES = 1000;
const MAX_STATE_ORIGINS = 100;
const MAX_STATE_ORIGIN_ENTRIES = 1000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateObjectError(): Error {
  return new Error("state is not a storage-state object — pass the string returned by save_state");
}

/**
 * Validate a parsed `save_state` value for `load_state`: cookies and
 * per-origin localStorage, every entry bounds-checked before anything is
 * applied (the restore clears the context first, so a shape error discovered
 * halfway through would leave the session emptied). Origins are normalized
 * to their http(s) origin; unknown extra fields are ignored, as they were
 * when only cookies were restored.
 */
export function validateStorageState(value: unknown): ParsedStorageState {
  if (!isPlainRecord(value)) throw stateObjectError();
  // Explicit null is PRESENT but not an array: `?? []` would silently treat
  // {"cookies":null} as "no cookies" and let a restore clear the session
  // instead of failing validation untouched (see docs/tools.md load_state).
  const rawCookies = value.cookies === undefined ? [] : value.cookies;
  const rawOrigins = value.origins === undefined ? [] : value.origins;
  if (!Array.isArray(rawCookies) || !Array.isArray(rawOrigins)) throw stateObjectError();
  if (rawCookies.length > MAX_STATE_COOKIES) {
    throw new Error(`state.cookies has ${rawCookies.length} entries (max ${MAX_STATE_COOKIES})`);
  }
  if (rawOrigins.length > MAX_STATE_ORIGINS) {
    throw new Error(`state.origins has ${rawOrigins.length} entries (max ${MAX_STATE_ORIGINS})`);
  }
  const cookies: StorageStateCookie[] = rawCookies.map((raw, i) => {
    if (!isPlainRecord(raw)) throw new Error(`state.cookies[${i}] is not an object`);
    const { name, value: cookieValue, domain, path, expires, httpOnly, secure, sameSite } = raw;
    if (
      typeof name !== "string" ||
      name === "" ||
      typeof cookieValue !== "string" ||
      typeof domain !== "string" ||
      domain === ""
    ) {
      throw new Error(`state.cookies[${i}] needs non-empty string name/domain and a string value`);
    }
    // Syntax/length bounds, enforced HERE: the restore clears the context
    // before applying, so anything Chromium would reject must fail
    // validation first instead of leaving the session emptied. Names with
    // separators or controls, space-bearing or mislabelled domains,
    // non-`/` paths, SameSite=None without Secure, and cookies over the
    // ~4KiB browser total are all platform-invalid.
    // eslint-disable-next-line no-control-regex
    if (name.length > 256 || /[\u0000-\u0020\u007f;,="\\]/.test(name)) {
      throw new Error(`state.cookies[${i}].name is not a valid cookie name`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(cookieValue)) {
      throw new Error(`state.cookies[${i}].value must not contain control characters`);
    }
    const bareDomain = (domain.startsWith(".") ? domain.slice(1) : domain).replace(/\.+$/, "");
    // An IP-literal cookie domain (a site served from an IPv6 literal) has
    // colons/brackets the label grammar below rejects; URLs parse those
    // exactly, so a bracketed or bare IPv6 literal that parses as a URL
    // host is valid here (an IPv4 literal already passes the label check).
    const isIpLiteralDomain = ((): boolean => {
      const candidate = bareDomain.startsWith("[") && bareDomain.endsWith("]") ? bareDomain.slice(1, -1) : bareDomain;
      if (!candidate.includes(":")) return false;
      try {
        new URL(`http://[${candidate}]/`);
        return true;
      } catch {
        return false;
      }
    })();
    const domainLabels = bareDomain.split(".");
    if (
      domain.length > 253 ||
      (!isIpLiteralDomain &&
        domainLabels.some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))
    ) {
      throw new Error(`state.cookies[${i}].domain ${JSON.stringify(truncateChars(domain, 100))} is not a valid domain`);
    }
    if (typeof path === "string" && path !== "" && !path.startsWith("/")) {
      throw new Error(`state.cookies[${i}].path must start with "/"`);
    }
    // eslint-disable-next-line no-control-regex
    if (typeof path === "string" && (path.length > 1024 || /[\u0000-\u001f\u007f]/.test(path))) {
      throw new Error(`state.cookies[${i}].path is too long or contains control characters`);
    }
    // Measured in UTF-8 BYTES, not UTF-16 units: 1500 emoji pass a `.length`
    // check at ~3000 units but are ~6000 bytes on the wire, over the limit.
    if (
      Buffer.byteLength(name, "utf8") +
        Buffer.byteLength(cookieValue, "utf8") +
        Buffer.byteLength(domain, "utf8") +
        (typeof path === "string" ? Buffer.byteLength(path, "utf8") : 0) >
      4096
    ) {
      throw new Error(`state.cookies[${i}] exceeds the ~4KiB cookie size limit`);
    }
    if (sameSite === "None" && secure !== true) {
      throw new Error(`state.cookies[${i}].sameSite "None" requires secure: true`);
    }
    // Playwright's cookie rewrite accepts expires -1 (session) or a Unix
    // timestamp up to 253402300799 (9999-12-31); anything else (e.g. -2)
    // would only fail INSIDE setStorageState, after existing cookies were
    // already cleared — so the range is enforced here, before anything is
    // applied.
    if (
      expires !== undefined &&
      (typeof expires !== "number" ||
        !Number.isFinite(expires) ||
        !(expires === -1 || (expires >= 0 && expires <= 253402300799)))
    ) {
      throw new Error(`state.cookies[${i}].expires must be -1 or a Unix timestamp between 0 and 253402300799`);
    }
    if (
      (httpOnly !== undefined && typeof httpOnly !== "boolean") ||
      (secure !== undefined && typeof secure !== "boolean")
    ) {
      throw new Error(`state.cookies[${i}].httpOnly/secure must be booleans`);
    }
    if (sameSite !== undefined && sameSite !== "Strict" && sameSite !== "Lax" && sameSite !== "None") {
      throw new Error(`state.cookies[${i}].sameSite must be "Strict", "Lax" or "None"`);
    }
    return {
      name,
      value: cookieValue,
      domain,
      path: typeof path === "string" && path !== "" ? path : "/",
      expires: typeof expires === "number" ? expires : -1,
      httpOnly: httpOnly === true,
      secure: secure === true,
      sameSite: sameSite === "Strict" || sameSite === "None" ? sameSite : "Lax",
    };
  });
  const origins: StorageStateOrigin[] = rawOrigins.map((raw, i) => {
    if (!isPlainRecord(raw)) throw new Error(`state.origins[${i}] is not an object`);
    if (typeof raw.origin !== "string") throw new Error(`state.origins[${i}].origin must be a string`);
    let origin: string;
    try {
      const url = new URL(raw.origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
      origin = url.origin;
    } catch {
      throw new Error(
        `state.origins[${i}].origin ${JSON.stringify(truncateChars(raw.origin, 100))} is not an http(s) origin`
      );
    }
    const rawEntries = raw.localStorage === undefined ? [] : raw.localStorage;
    if (!Array.isArray(rawEntries)) throw new Error(`state.origins[${i}].localStorage must be an array`);
    if (rawEntries.length > MAX_STATE_ORIGIN_ENTRIES) {
      throw new Error(
        `state.origins[${i}].localStorage has ${rawEntries.length} entries (max ${MAX_STATE_ORIGIN_ENTRIES})`
      );
    }
    const localStorage = rawEntries.map((entry, j) => {
      if (!isPlainRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") {
        throw new Error(`state.origins[${i}].localStorage[${j}] needs string name and value`);
      }
      // No per-entry size cap here: Chromium's storageState() imposes
      // none (only a whole-origin quota of several MB), so a cap here
      // would break the save_state → load_state round-trip for entries
      // the browser itself produced. The total is bounded by the entry
      // COUNT caps above plus each caller's own byte cap (the profile
      // store's MAX_PROFILE_BYTES, the transport's body limit).
      return { name: entry.name, value: entry.value };
    });
    return { origin, localStorage };
  });
  // Two origins can normalize to the same origin ("https://a.example/" and
  // "https://a.example:443"): merge them (later same-name entries winning)
  // instead of returning duplicates Playwright's origin map would silently
  // collapse to only the last.
  const mergedOrigins = new Map<string, StorageStateOrigin>();
  for (const origin of origins) {
    const existing = mergedOrigins.get(origin.origin);
    if (existing === undefined) {
      mergedOrigins.set(origin.origin, origin);
      continue;
    }
    const byName = new Map(existing.localStorage.map((entry) => [entry.name, entry]));
    for (const entry of origin.localStorage) byName.set(entry.name, entry);
    if (byName.size > MAX_STATE_ORIGIN_ENTRIES) {
      throw new Error(
        `state.origins for ${origin.origin} merges to ${byName.size} localStorage entries (max ${MAX_STATE_ORIGIN_ENTRIES})`
      );
    }
    existing.localStorage = [...byName.values()];
  }
  return { cookies, origins: [...mergedOrigins.values()] };
}

/** Parse and validate the JSON string `load_state` was handed. */
export function parseStorageStateJson(json: string): ParsedStorageState {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch {
    throw new Error("state is not valid JSON — pass the string returned by save_state");
  }
  return validateStorageState(value);
}
