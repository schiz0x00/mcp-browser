// Pure crawl planning: URL normalization, the breadth-first frontier,
// include/exclude matching, and robots.txt parsing/matching. No browser,
// config, or I/O dependencies — BrowserSession feeds this module page URLs
// and robots.txt bodies and acts on its decisions, and every rule here is
// unit-tested in src/crawl.test.ts.
import { parseUrlPattern, truncateChars } from "./analysis";
import { redactUrlsInText } from "./redact";
import { registrableSuffix } from "./insight";

/** Longest URL the crawler will carry from a page into its frontier. */
export const MAX_CRAWL_URL_LENGTH = 8192;
/** Most links considered from one page. */
export const MAX_CRAWL_LINKS_PER_PAGE = 500;
/** Crawl-delay from robots.txt is honoured up to this many milliseconds. */
export const MAX_ROBOTS_DELAY_MS = 10000;
/** Robots patterns longer than this are ignored at parse time. */
export const MAX_ROBOTS_PATTERN_LENGTH = 1024;
/** Winning robots rules considered per origin, however large the file. */
export const MAX_ROBOTS_RULES = 1000;

/**
 * Normalize a discovered URL for the frontier: resolve it against `base`,
 * drop the fragment, drop non-http(s) targets, remove default ports, and
 * reject over-long URLs. Query strings are kept — they routinely identify
 * distinct pages. Returns null for anything that should be dropped
 * silently (a `mailto:` link is not a crawl result, failed or otherwise).
 */
export function normalizeCrawlUrl(rawUrl: string, base?: string): string | null {
  let url: URL;
  try {
    url = base !== undefined ? new URL(rawUrl, base) : new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
    url.port = "";
  }
  const href = url.href;
  return href.length <= MAX_CRAWL_URL_LENGTH ? href : null;
}

/** True when both URLs share an origin (scheme, host and port). */
export function sameCrawlOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * True when both URLs belong to the same site — the same last-two-labels
 * suffix (see `registrableSuffix`: no public-suffix list, IP literals
 * compare whole). This is the widest reach `sameOrigin: false` allows.
 * Note the documented consequence of the last-two-labels heuristic:
 * distinct registrable domains under one two-label suffix (every
 * `*.co.uk` host) count as the same site.
 */
export function sameCrawlSite(a: string, b: string): boolean {
  try {
    const hostA = new URL(a).hostname;
    const hostB = new URL(b).hostname;
    if (hostA === "" || hostB === "") return false;
    return registrableSuffix(hostA) === registrableSuffix(hostB);
  } catch {
    return false;
  }
}

/** Whether a response Content-Type is a page the crawler can parse for links. */
export function isHtmlContentType(contentType: string | null | undefined): boolean {
  return /text\/html\b|application\/xhtml\+xml\b/i.test(contentType ?? "");
}

// --- include/exclude patterns ---------------------------------------------------

/** A compiled include/exclude pattern, matched against a normalized URL. */
export type CrawlPatternMatcher = (url: string) => boolean;

/**
 * Compile one crawl include/exclude pattern: a `/.../flags` regex (the same
 * parser request rules use, nested-quantifier guard included) or, for
 * anything else, a plain URL substring. Deliberately NOT a glob — the crawl
 * filters are documented as substrings or regexes.
 */
export function compileCrawlPattern(pattern: string): CrawlPatternMatcher {
  if (pattern.startsWith("/")) {
    const parsed = parseUrlPattern(pattern);
    // parseUrlPattern classifies every "/"-leading pattern as a regex
    // (and throws on a malformed one), so the match is always a RegExp here.
    const re = parsed.match as RegExp;
    // Reset lastIndex before every test: a stateful (sticky/global) RegExp
    // would otherwise carry its match position into the next URL and
    // nondeterministically fail patterns it should match. The input is
    // capped at MAX_CRAWL_URL_LENGTH: caller regexes run on the event
    // loop, and bounding what each test sees bounds backtracking work
    // (normalized crawl URLs are already within this cap).
    return (url) => {
      re.lastIndex = 0;
      return re.test(url.length > MAX_CRAWL_URL_LENGTH ? url.slice(0, MAX_CRAWL_URL_LENGTH) : url);
    };
  }
  return (url) => url.includes(pattern);
}

export function compileCrawlPatterns(patterns: readonly string[] | undefined): CrawlPatternMatcher[] {
  return (patterns ?? []).map((pattern) => compileCrawlPattern(pattern));
}

/**
 * Whether a URL passes the include/exclude filters: with an include list
 * present, at least one include must match; any exclude match vetoes (an
 * exclude wins over an include when both match).
 */
export function crawlUrlIncluded(
  url: string,
  include: readonly CrawlPatternMatcher[],
  exclude: readonly CrawlPatternMatcher[]
): boolean {
  if (exclude.some((matches) => matches(url))) return false;
  if (include.length === 0) return true;
  return include.some((matches) => matches(url));
}

// --- frontier -------------------------------------------------------------------

export interface CrawlFrontierItem {
  url: string;
  depth: number;
}

export type CrawlLinkDecision = "enqueued" | "duplicate" | "offsite" | "filtered" | "limit";

/**
 * The breadth-first frontier: a FIFO queue plus every URL ever considered,
 * so each normalized URL is classified exactly once. A repeat encounter
 * (a link cycle, a `#fragment` twin, a second page linking the same target)
 * is a `duplicate`; the first encounter is judged offsite first, then by
 * the include/exclude filters, and enqueued only if both pass. The caller
 * checks depth before considering a page's links at all, and robots.txt at
 * visit time, so this class stays synchronous and pure.
 */
/** Cap on the total characters of URLs retained in the frontier's seen
 * set (and, by reference, its queue) for one crawl: attacker pages can
 * carry 500 near-8192-char hrefs per page, and retaining every one for a
 * 50-page crawl would pin ~200MiB per session. Past the cap an eligible
 * link is not retained or enqueued (decision "limit"); only a fixed-size
 * hash of it is kept, so a repeat encounter is still classified
 * "duplicate" (and counted once) instead of being re-judged — and
 * re-counted — as offsite/filtered/limit on every encounter. */
export const MAX_FRONTIER_SEEN_CHARS = 4 * 1024 * 1024;

export class CrawlFrontier {
  readonly queue: CrawlFrontierItem[] = [];
  private readonly seen = new Set<string>();
  /** Fixed-size hashes of URLs seen past the retention cap: enough to
   * recognise a repeat encounter as a duplicate without retaining the
   * (potentially 8192-char) URL itself. */
  private readonly seenHashes = new Set<string>();
  private seenChars = 0;
  private startUrl: string;

  constructor(
    startUrl: string,
    private readonly opts: {
      sameOrigin: boolean;
      include: readonly CrawlPatternMatcher[];
      exclude: readonly CrawlPatternMatcher[];
    }
  ) {
    this.startUrl = startUrl;
    this.remember(startUrl);
    this.queue.push({ url: startUrl, depth: 0 });
  }

  private remember(url: string): boolean {
    if (this.seenChars + url.length > MAX_FRONTIER_SEEN_CHARS) {
      this.seenHashes.add(CrawlFrontier.hashOf(url));
      return false;
    }
    this.seen.add(url);
    this.seenChars += url.length;
    return true;
  }

  /** A small deterministic fingerprint of a URL (two 32-bit mixes), used
   * only past the retention cap so repeat classification stays exact
   * without retaining the URL. */
  private static hashOf(url: string): string {
    let h1 = 0xdeadbeef ^ url.length;
    let h2 = 0x41c6ce57 ^ url.length;
    for (let i = 0; i < url.length; i++) {
      const ch = url.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${(h2 >>> 0).toString(36)}:${(h1 >>> 0).toString(36)}`;
  }

  /** How many distinct URLs have been considered (queued, skipped or visited). */
  get considered(): number {
    return this.seen.size + this.seenHashes.size;
  }

  /** Adopt a new basis URL for the origin/site comparisons when the
   * start page redirected WITHIN the crawl's own reach (e.g.
   * http://example.com/ → https://example.com/, or between subdomains
   * of the same site when `sameOrigin: false`): its links were resolved
   * against the FINAL url, so judging them against the pre-redirect
   * start would class every one offsite. A redirect to a DIFFERENT
   * host (sameOrigin) or a different site (sameOrigin: false) is never
   * adopted: the original basis stands, so the redirect target's links
   * are judged offsite instead of silently widening the crawl to an
   * unrelated host the start URL merely bounced to. */
  rebase(newStartUrl: string): void {
    if (newStartUrl === this.startUrl) return;
    const hostAdoptable = ((): boolean => {
      try {
        const from = new URL(this.startUrl);
        const to = new URL(newStartUrl);
        return this.opts.sameOrigin ? from.hostname === to.hostname : sameCrawlSite(newStartUrl, this.startUrl);
      } catch {
        return false;
      }
    })();
    if (!hostAdoptable) return;
    this.startUrl = newStartUrl;
    this.remember(newStartUrl);
  }

  /** Classify one normalized link found at `fromDepth`; enqueues it (at
   * `fromDepth + 1`) when the decision is "enqueued". Classification runs
   * BEFORE the retention budget is charged, so junk links (offsite/filtered)
   * cannot exhaust the budget and then misclassify every later eligible
   * link as "filtered": past the budget an eligible link is "limit" (not
   * retained, not enqueued), and an offsite/filtered link is still judged
   * correctly — it just is not retained for duplicate detection. */
  consider(url: string, fromDepth: number): CrawlLinkDecision {
    if (this.seen.has(url) || this.seenHashes.has(CrawlFrontier.hashOf(url))) return "duplicate";
    const onSite = this.opts.sameOrigin ? sameCrawlOrigin(url, this.startUrl) : sameCrawlSite(url, this.startUrl);
    if (!onSite) {
      this.remember(url);
      return "offsite";
    }
    if (!crawlUrlIncluded(url, this.opts.include, this.opts.exclude)) {
      this.remember(url);
      return "filtered";
    }
    if (!this.remember(url)) return "limit";
    this.queue.push({ url, depth: fromDepth + 1 });
    return "enqueued";
  }

  next(): CrawlFrontierItem | undefined {
    return this.queue.shift();
  }
}

// --- robots.txt -----------------------------------------------------------------

export interface RobotsRule {
  type: "allow" | "disallow";
  pattern: string;
}

export interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
  crawlDelaySeconds?: number;
}

export interface RobotsFile {
  groups: RobotsGroup[];
}

/**
 * Parse a robots.txt body. Groups are `User-agent` blocks followed by
 * Allow/Disallow/Crawl-delay lines; `#` comments are stripped, field names
 * are case-insensitive, and an empty `Disallow:` (allow everything) carries
 * no rule, so it is dropped rather than recorded as a match-nothing rule.
 * Anything unrecognized is ignored, as robots.txt parsers are expected to.
 */
export function parseRobots(text: string): RobotsFile {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let currentHasRules = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (current === undefined || currentHasRules) {
        current = { agents: [], rules: [] };
        groups.push(current);
        currentHasRules = false;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (current === undefined) continue;
    if (field === "allow" || field === "disallow") {
      currentHasRules = true;
      // Over-long patterns are dropped, not matched: the matcher below is
      // linear, but a 60KB pattern (the file cap) still costs per-URL work
      // proportional to its length for zero legitimate benefit. Dropping
      // is fail-open for robots purposes (a politeness mechanism — the
      // SSRF guard, not robots.txt, bounds where the crawl may go).
      if (value !== "" && value.length <= MAX_ROBOTS_PATTERN_LENGTH) {
        current.rules.push({ type: field, pattern: value });
      }
    } else if (field === "crawl-delay") {
      currentHasRules = true;
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0 && current.crawlDelaySeconds === undefined) {
        current.crawlDelaySeconds = seconds;
      }
    }
  }
  return { groups };
}

/** The rules governing `agent` (default this crawler's `mcp-browser`
 * token): groups naming the agent exactly (case-insensitively) win over
 * `*` groups; with no exact group, the `*` groups apply. Multiple winning
 * groups merge — rules union, and the first Crawl-delay stated wins. */
export function selectRobotsRules(
  file: RobotsFile,
  agent = "mcp-browser"
): { rules: RobotsRule[]; crawlDelaySeconds?: number } {
  const wanted = agent.toLowerCase();
  const exact = file.groups.filter((g) => g.agents.some((a) => a === wanted));
  const winners = exact.length > 0 ? exact : file.groups.filter((g) => g.agents.some((a) => a === "*"));
  const rules: RobotsRule[] = [];
  let crawlDelaySeconds: number | undefined;
  for (const group of winners) {
    for (const rule of group.rules) {
      if (rules.length < MAX_ROBOTS_RULES) rules.push(rule);
    }
    if (crawlDelaySeconds === undefined && group.crawlDelaySeconds !== undefined) {
      crawlDelaySeconds = group.crawlDelaySeconds;
    }
  }
  return crawlDelaySeconds !== undefined ? { rules, crawlDelaySeconds } : { rules };
}

/** Match one robots pattern against `pathWithQuery` WITHOUT building a
 * RegExp from page-controlled input (a `/*a*a*…*$` pattern compiled to
 * `^/.*a.*a…*$` backtracks exponentially on a long run of `a`s and
 * freezes the event loop — the pattern comes from the origin being
 * crawled). Only `*` is special: split the pattern into literal
 * segments at each `*`; the first segment must be a prefix, middle
 * segments must occur in order (earliest occurrence first — leaving
 * maximal room for the rest can only help), and a trailing `$` anchors
 * the last segment at the end of the string. Unanchored patterns match
 * a prefix. Each segment search moves forward only, so the work is
 * linear in the input plus the pattern, never exponential. */
/** One robots rule compiled once (segments split at load, not per URL):
 * a hostile robots.txt can carry ~1000 rules while a crawl checks hundreds
 * of URLs against them, and re-splitting every pattern per URL is a
 * synchronous multi-second burst on the event loop. */
interface CompiledRobotsRule {
  type: "allow" | "disallow";
  length: number;
  anchored: boolean;
  segments: string[];
  first: string;
}

function compileRobotsRule(rule: RobotsRule): CompiledRobotsRule {
  const anchored = rule.pattern.endsWith("$");
  const body = anchored ? rule.pattern.slice(0, -1) : rule.pattern;
  const segments = body.split("*");
  return { type: rule.type, length: rule.pattern.length, anchored, segments, first: segments[0] ?? "" };
}

function compiledRobotsMatches(rule: CompiledRobotsRule, pathWithQuery: string): boolean {
  const { anchored, segments, first } = rule;
  if (!pathWithQuery.startsWith(first)) return false;
  let pos = first.length;
  // An anchored pattern's last segment must end the string; every
  // segment before it (and every segment of an unanchored pattern) is
  // found in order. A pattern ending in `*` has an empty last segment.
  const lastIndex = segments.length - 1;
  const orderedEnd = anchored ? lastIndex : segments.length;
  for (let s = 1; s < orderedEnd; s++) {
    const segment = segments[s] as string;
    if (segment === "") continue;
    const at = pathWithQuery.indexOf(segment, pos);
    if (at === -1) return false;
    pos = at + segment.length;
  }
  if (anchored && segments.length === 1) return pathWithQuery === first;
  if (anchored) {
    const last = segments[lastIndex] as string;
    if (last === "") return true;
    return pathWithQuery.endsWith(last) && pathWithQuery.length - last.length >= pos;
  }
  return true;
}

/** Compiled rules cached by the identity of the rules array `selectRobotsRules`
 * returns (the crawler caches that array per origin, so compilation happens
 * once per origin, not once per URL). Sorted longest-pattern first with
 * Allow before Disallow at equal length, so the FIRST match is the winner
 * (longest match wins; Allow wins ties) and the scan stops there. */
const compiledRobotsCache = new WeakMap<readonly RobotsRule[], CompiledRobotsRule[]>();

function compiledRobots(rules: readonly RobotsRule[]): CompiledRobotsRule[] {
  let compiled = compiledRobotsCache.get(rules);
  if (compiled === undefined) {
    compiled = rules
      .map(compileRobotsRule)
      .sort((a, b) => b.length - a.length || (a.type === b.type ? 0 : a.type === "allow" ? -1 : 1));
    compiledRobotsCache.set(rules, compiled);
  }
  return compiled;
}

/**
 * Whether `pathWithQuery` (a URL's pathname plus search string) may be
 * fetched under `rules`: the longest matching pattern wins, an Allow wins
 * a length tie, and no match at all means allowed.
 */
export function robotsAllows(rules: readonly RobotsRule[], pathWithQuery: string): boolean {
  // Compiled once per rules array and sorted longest-first (Allow wins a
  // length tie), so the first match decides and the rest cannot beat it.
  for (const rule of compiledRobots(rules)) {
    if (compiledRobotsMatches(rule, pathWithQuery)) return rule.type === "allow";
  }
  return true;
}

/** Whether `url` may be fetched under a parsed robots.txt for this crawler. */
export function robotsAllowsUrl(file: RobotsFile, rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false; // unparseable is not a crawlable URL anyway
  }
  return robotsAllows(selectRobotsRules(file).rules, `${url.pathname}${url.search}`);
}

/**
 * The politeness delay between page loads: the caller's `delayMs`, raised
 * to the origin's Crawl-delay when robots.txt states a larger one, capped
 * at MAX_ROBOTS_DELAY_MS — a hostile robots.txt must not be able to make
 * one crawl call sleep for minutes between pages.
 */
export function effectiveCrawlDelayMs(delayMs: number, crawlDelaySeconds?: number): number {
  if (crawlDelaySeconds === undefined) return delayMs;
  const robotMs = Math.min(MAX_ROBOTS_DELAY_MS, Math.round(crawlDelaySeconds * 1000));
  return Math.max(delayMs, robotMs);
}

/** Clean a page-failure message for a crawl page record: URLs inside it
 * lose their credentials (a goto error echoes the URL it failed on), and
 * the result is capped like every other page-controlled string. */
export function cleanCrawlError(message: string, maxChars = 500): string {
  return truncateChars(redactUrlsInText(message).replace(/\s+/g, " ").trim(), maxChars);
}
