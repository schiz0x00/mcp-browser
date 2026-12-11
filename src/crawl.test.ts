// Pure crawl-planning rules (src/crawl.ts): URL normalization, frontier
// decisions, include/exclude matching, and robots.txt parsing/matching.
// No browser involved.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CrawlFrontier,
  cleanCrawlError,
  compileCrawlPattern,
  effectiveCrawlDelayMs,
  isHtmlContentType,
  normalizeCrawlUrl,
  parseRobots,
  robotsAllows,
  robotsAllowsUrl,
  sameCrawlOrigin,
  sameCrawlSite,
  selectRobotsRules,
} from "./crawl";
import { buildCrawlSitePrompt } from "./prompts";

test("normalizeCrawlUrl: resolves, drops fragments and default ports, keeps query, drops non-http(s)", () => {
  assert.equal(normalizeCrawlUrl("/a/b?x=1#frag", "http://a.example/base/page"), "http://a.example/a/b?x=1");
  assert.equal(normalizeCrawlUrl("http://a.example:80/x"), "http://a.example/x", "default http port stripped");
  assert.equal(normalizeCrawlUrl("https://a.example:443/x"), "https://a.example/x", "default https port stripped");
  assert.equal(normalizeCrawlUrl("http://a.example:8080/x"), "http://a.example:8080/x", "non-default port kept");
  assert.equal(normalizeCrawlUrl("#only-fragment", "http://a.example/p"), "http://a.example/p");
  assert.equal(normalizeCrawlUrl("mailto:a@b.example"), null);
  assert.equal(normalizeCrawlUrl("javascript:void(0)"), null);
  assert.equal(normalizeCrawlUrl("data:text/html,hi"), null);
  assert.equal(normalizeCrawlUrl("ftp://a.example/x"), null);
  assert.equal(normalizeCrawlUrl("not a url"), null);
  assert.equal(normalizeCrawlUrl(`/x${"y".repeat(9000)}`, "http://a.example/"), null, "over-long URLs dropped");
  assert.equal(
    normalizeCrawlUrl("http://a.example/p?Token=abc&q=1"),
    "http://a.example/p?Token=abc&q=1",
    "query strings are kept verbatim (normalization is not redaction)"
  );
});

test("sameCrawlOrigin / sameCrawlSite: exact origin, then last-two-labels site", () => {
  assert.equal(sameCrawlOrigin("http://a.example/x", "http://a.example:80/y"), true, "default port is same origin");
  assert.equal(sameCrawlOrigin("http://a.example:8080/x", "http://a.example/x"), false, "port differs");
  assert.equal(sameCrawlOrigin("https://a.example/x", "http://a.example/x"), false, "scheme differs");
  assert.equal(sameCrawlSite("http://sub.a.example/x", "http://other.a.example:9000/y"), true);
  assert.equal(sameCrawlSite("http://a.example/x", "http://b.example/y"), false);
  assert.equal(sameCrawlSite("http://127.0.0.1:9000/x", "http://127.0.0.1:8000/y"), true, "same IP literal host");
  assert.equal(sameCrawlSite("http://127.0.0.1/x", "http://127.0.0.2/x"), false, "IP literals compare whole");
  assert.equal(sameCrawlSite("not a url", "http://a.example/"), false);
});

test("isHtmlContentType: html/xhtml only", () => {
  assert.equal(isHtmlContentType("text/html; charset=utf-8"), true);
  assert.equal(isHtmlContentType("application/xhtml+xml"), true);
  assert.equal(isHtmlContentType("text/plain"), false);
  assert.equal(isHtmlContentType("application/json"), false);
  assert.equal(isHtmlContentType(null), false);
  assert.equal(isHtmlContentType(undefined), false);
});

test("compileCrawlPattern: substrings verbatim, /regex/ via the shared pattern parser", () => {
  const sub = compileCrawlPattern("/docs/");
  assert.equal(sub("http://a.example/docs/page"), true, "a leading slash alone still parses as regex /docs/ — matches");
  const plain = compileCrawlPattern("docs/page");
  assert.equal(plain("http://a.example/docs/page"), true);
  assert.equal(plain("http://a.example/docs"), false);
  const re = compileCrawlPattern("/\\/items\\/[0-9]+$/i");
  assert.equal(re("http://a.example/items/42"), true);
  assert.equal(re("http://a.example/items/abc"), false);
  const star = compileCrawlPattern("*.png");
  assert.equal(star("http://a.example/x*.png"), true, "substring, not glob: * is literal");
  assert.equal(star("http://a.example/x.png"), false);
  assert.throws(() => compileCrawlPattern("/[/"), /Invalid regex/);
  assert.throws(() => compileCrawlPattern("/(a+)+$/"), /catastrophic|nested/);
  // Bypass shapes of the textbook nested-quantifier check.
  for (const evil of ["/(a|aa)+$/", "/((a)+)+$/", "/(a+){2,}$/"]) {
    assert.throws(() => compileCrawlPattern(evil), /catastrophic/, evil);
  }
  // A lookbehind prefix must not make the screen skip the rest of the
  // pattern: `(?<=` is not a named group, so scanning for its `>` would
  // consume everything after it unchecked.
  assert.throws(() => compileCrawlPattern("/(?<=a)((b|bb)+)$/"), /catastrophic/);
  assert.throws(() => compileCrawlPattern("/(?<!a)(x+)+$/"), /catastrophic/);
  assert.throws(() => compileCrawlPattern("/(?<=(a|aa)+)$/"), /catastrophic/);
  // Named groups and plain quantified literals remain allowed.
  assert.equal(compileCrawlPattern("/(?<word>a+)b/")("xaab"), true);
  assert.equal(compileCrawlPattern("/(?<=a)b/")("ab"), true);
  // A sticky-flag pattern matches deterministically, call after call:
  // lastIndex is reset per test, and the shared parser drops `y`.
  const sticky = compileCrawlPattern("/^https://a\\.example/api/y");
  assert.equal(sticky("https://a.example/api/1"), true);
  assert.equal(sticky("https://a.example/api/2"), true, "second distinct URL still matches");
  assert.equal(sticky("https://a.example/other"), false);
});

test("CrawlFrontier: BFS order, duplicate/offsite/filtered decisions, same-site widening", () => {
  const start = "http://a.example/";
  const strict = new CrawlFrontier(start, { sameOrigin: true, include: [], exclude: [] });
  assert.deepEqual(strict.next(), { url: start, depth: 0 });
  assert.equal(strict.consider("http://a.example/x", 0), "enqueued");
  assert.equal(strict.consider("http://a.example/x", 0), "duplicate", "second encounter is a duplicate");
  assert.equal(strict.consider("http://a.example/x", 1), "duplicate", "even from another page/depth");
  assert.equal(strict.consider("http://a.example:8080/x", 0), "offsite", "other port is offsite when sameOrigin");
  assert.equal(strict.consider("http://other.example/x", 0), "offsite");
  assert.deepEqual(
    strict.queue.map((i) => i.url),
    ["http://a.example/x"]
  );

  const siteWide = new CrawlFrontier(start, { sameOrigin: false, include: [], exclude: [] });
  siteWide.next();
  assert.equal(siteWide.consider("http://sub.a.example/x", 0), "enqueued", "subdomain allowed same-site");
  assert.equal(siteWide.consider("http://a.example:9000/y", 0), "enqueued", "other port allowed same-site");
  assert.equal(siteWide.consider("http://elsewhere.example/z", 0), "offsite", "unrelated site never enqueued");

  const filtered = new CrawlFrontier(start, {
    sameOrigin: true,
    include: [compileCrawlPattern("docs")],
    exclude: [compileCrawlPattern("secret")],
  });
  filtered.next();
  assert.equal(filtered.consider("http://a.example/docs/page", 0), "enqueued");
  assert.equal(filtered.consider("http://a.example/blog/post", 0), "filtered", "no include match");
  assert.equal(filtered.consider("http://a.example/docs/secret-page", 0), "filtered", "exclude wins over include");
  assert.equal(filtered.consider("http://a.example/blog/post", 2), "duplicate", "a skipped URL is still seen once");
});

test("CrawlFrontier.rebase: a redirected start page adopts its final URL as the origin basis", () => {
  const frontier = new CrawlFrontier("http://a.example/", { sameOrigin: true, include: [], exclude: [] });
  frontier.next();
  assert.equal(
    frontier.consider("https://a.example/x", 0),
    "offsite",
    "https is a different origin from the http start"
  );
  frontier.rebase("https://a.example/");
  assert.equal(frontier.consider("https://a.example/y", 0), "enqueued", "links resolve against the final URL");
  assert.equal(frontier.consider("http://a.example/z", 0), "offsite", "the pre-redirect origin no longer counts");
  assert.equal(frontier.consider("https://a.example/", 0), "duplicate", "the final URL itself is seen");
  assert.equal(frontier.consider("http://a.example/", 0), "duplicate", "the original start URL stays seen");
});

test("robotsAllows: hostile star patterns match in linear time (no RegExp from page input)", { timeout: 5000 }, () => {
  // 40 `*` segments against a 4000-char run with no closing `b`: the old
  // RegExp compilation (`^/.*a.*a…*b$`) backtracks exponentially here.
  const pattern = `/${"*a".repeat(40)}*b$`;
  assert.equal(robotsAllows([{ type: "disallow", pattern }], `/${"a".repeat(4000)}!`), true, "no b: allowed, fast");
  assert.equal(robotsAllows([{ type: "disallow", pattern }], `/${"a".repeat(4000)}b`), false, "ends in b: disallowed");
  // Anchored single-segment patterns are exact, not prefixes.
  assert.equal(robotsAllows([{ type: "disallow", pattern: "/exact$" }], "/exact"), false);
  assert.equal(robotsAllows([{ type: "disallow", pattern: "/exact$" }], "/exactly"), true);
  assert.equal(robotsAllows([{ type: "disallow", pattern: "/exact" }], "/exactly"), false, "unanchored is a prefix");
  // Over-long patterns are dropped at parse time.
  const huge = parseRobots(`User-agent: *\nDisallow: /${"x".repeat(5000)}\n`);
  assert.deepEqual(huge.groups[0].rules, []);
});

test("CrawlFrontier.rebase: a cross-host redirect target is never adopted as the basis", () => {
  const strict = new CrawlFrontier("https://trusted.example/out", { sameOrigin: true, include: [], exclude: [] });
  strict.next();
  strict.rebase("https://evil.example/");
  assert.equal(strict.consider("https://evil.example/x", 0), "offsite", "redirect target stays offsite");
  assert.equal(strict.consider("https://trusted.example/back", 0), "enqueued", "original basis stands");
  // Same-host scheme/port changes still rebase (the http→https case).
  const schemeOnly = new CrawlFrontier("http://a.example/", { sameOrigin: true, include: [], exclude: [] });
  schemeOnly.next();
  schemeOnly.rebase("https://a.example:8443/");
  assert.equal(schemeOnly.consider("https://a.example:8443/y", 0), "enqueued");
  // sameOrigin:false adopts within the same site, refuses across sites.
  const siteWide = new CrawlFrontier("https://a.example/", { sameOrigin: false, include: [], exclude: [] });
  siteWide.next();
  siteWide.rebase("https://sub.a.example/");
  assert.equal(siteWide.consider("https://sub.a.example/y", 0), "enqueued");
  const crossSite = new CrawlFrontier("https://a.example/", { sameOrigin: false, include: [], exclude: [] });
  crossSite.next();
  crossSite.rebase("https://other.example/");
  assert.equal(crossSite.consider("https://other.example/y", 0), "offsite");
});

test("CrawlFrontier: retained URL bytes are capped (long-href link farms)", () => {
  const frontier = new CrawlFrontier("http://a.example/", { sameOrigin: true, include: [], exclude: [] });
  frontier.next();
  let decision = "";
  let limitUrl = "";
  for (let i = 0; i < 2000 && decision !== "limit"; i++) {
    const url = `http://a.example/${i}/${"x".repeat(7000)}`;
    decision = frontier.consider(url, 0);
    limitUrl = url;
  }
  assert.equal(decision, "limit", "past the retention cap eligible links are not retained/enqueued");
  assert.ok(frontier.considered < 1000, `considered stays bounded, got ${frontier.considered}`);
  // A repeat encounter past the cap is still a duplicate (counted once),
  // not a second "limit" — the frontier keeps a hash of the URL.
  const consideredAtLimit = frontier.considered;
  assert.equal(frontier.consider(limitUrl, 0), "duplicate", "repeat past the cap is a duplicate");
  assert.equal(frontier.considered, consideredAtLimit, "and does not inflate the considered count");
  // Classification does not depend on the exhausted budget: an offsite
  // link is still "offsite" (not blanket-filtered) past the cap, and its
  // repeat is a duplicate rather than a second offsite count.
  assert.equal(frontier.consider("http://other.example/x", 0), "offsite");
  assert.equal(frontier.consider("http://other.example/x", 1), "duplicate");
});

test("cleanCrawlError: credentials scrubbed, whitespace collapsed, capped by code point", () => {
  const scrubbed = cleanCrawlError("failed at https://a.example/?token=SECRETVALUE&page=1");
  assert.ok(!scrubbed.includes("SECRETVALUE"), scrubbed);
  assert.equal(cleanCrawlError("a\n\n  b\tc  "), "a b c");
  assert.equal(Array.from(cleanCrawlError("x".repeat(600))).length, 500);
  assert.equal(Array.from(cleanCrawlError("😀".repeat(600))).length, 500, "never splits a surrogate pair");
  assert.equal(cleanCrawlError("hello world", 5), "hello");
});

test("selectRobotsRules: at most 1000 winning rules are kept, in order", () => {
  const lines = ["User-agent: *"];
  for (let i = 0; i < 1000; i++) lines.push(`Disallow: /other${i}`);
  lines.push("Disallow: /only-1000");
  const selected = selectRobotsRules(parseRobots(lines.join("\n")));
  assert.equal(selected.rules.length, 1000);
  assert.deepEqual(selected.rules[0], { type: "disallow", pattern: "/other0" });
  assert.deepEqual(selected.rules.at(-1), { type: "disallow", pattern: "/other999" });
  assert.equal(robotsAllows(selected.rules, "/only-1000"), true, "the 1001st rule is past the cap and ignored");
});

test("parseRobots/selectRobotsRules: agent groups, * fallback, specific-group precedence, comments", () => {
  const file = parseRobots(
    [
      "# a comment",
      "User-agent: *",
      "Disallow: /star-only",
      "Crawl-delay: 5",
      "",
      "USER-AGENT: mcp-browser",
      "Disallow: /private",
      "Allow: /private/public",
      "",
      "User-agent: otherbot",
      "Disallow: /",
    ].join("\n")
  );
  const mine = selectRobotsRules(file);
  assert.deepEqual(mine.rules, [
    { type: "disallow", pattern: "/private" },
    { type: "allow", pattern: "/private/public" },
  ]);
  assert.equal(mine.crawlDelaySeconds, undefined, "the * group's delay does not leak into the specific group");

  const star = selectRobotsRules(file, "someone-else");
  assert.deepEqual(star.rules, [{ type: "disallow", pattern: "/star-only" }]);
  assert.equal(star.crawlDelaySeconds, 5);

  const merged = parseRobots("User-agent: *\nDisallow: /a\n\nUser-agent: *\nDisallow: /b\n");
  assert.deepEqual(selectRobotsRules(merged).rules, [
    { type: "disallow", pattern: "/a" },
    { type: "disallow", pattern: "/b" },
  ]);
});

test("robotsAllows: longest match wins, * and $ patterns, Allow wins ties, empty Disallow allows", () => {
  const rules = parseRobots(
    ["User-agent: *", "Disallow: /private", "Allow: /private/public", "Disallow: /*.pdf$", "Disallow: /tmp/*"].join(
      "\n"
    )
  ).groups[0].rules;
  assert.equal(robotsAllows(rules, "/index"), true);
  assert.equal(robotsAllows(rules, "/private/page"), false);
  assert.equal(robotsAllows(rules, "/private/public/page"), true, "longer Allow beats shorter Disallow");
  assert.equal(robotsAllows(rules, "/files/report.pdf"), false, "* spans the path, $ anchors the end");
  assert.equal(robotsAllows(rules, "/files/report.pdf?dl=1"), true, "$ anchors past the query too");
  assert.equal(robotsAllows(rules, "/tmp/x/y"), false);

  const tie = parseRobots("User-agent: *\nDisallow: /same\nAllow: /same\n").groups[0].rules;
  assert.equal(robotsAllows(tie, "/same"), true, "equal-length Allow wins");

  const empty = parseRobots("User-agent: *\nDisallow:\n").groups[0].rules;
  assert.deepEqual(empty, [], "an empty Disallow carries no rule");
  assert.equal(robotsAllows(empty, "/anything"), true);
});

test("robotsAllowsUrl + effectiveCrawlDelayMs: path+query matching, delay raised and capped", () => {
  const file = parseRobots("User-agent: mcp-browser\nDisallow: /search?\nCrawl-delay: 30\n");
  assert.equal(robotsAllowsUrl(file, "http://a.example/search?q=x"), false, "query participates in matching");
  assert.equal(robotsAllowsUrl(file, "http://a.example/other"), true);
  assert.equal(robotsAllowsUrl(file, "not a url"), false);

  assert.equal(effectiveCrawlDelayMs(250, undefined), 250);
  assert.equal(effectiveCrawlDelayMs(250, 2), 2000, "Crawl-delay raises the delay");
  assert.equal(effectiveCrawlDelayMs(5000, 2), 5000, "the caller's larger delay stands");
  assert.equal(effectiveCrawlDelayMs(250, 30), 10000, "Crawl-delay is capped at 10000ms");
});

test("buildCrawlSitePrompt: names crawl, repeats the untrusted warning, echoes limits", () => {
  const result = buildCrawlSitePrompt(
    { url: "https://a.example/", maxPages: 5, extract: "text" },
    { allowEvaluate: false }
  );
  const message = result.messages[0];
  assert.equal(message.role, "user");
  assert.equal(message.content.type, "text");
  const text = message.content.text ?? "";
  assert.match(text, /untrusted/);
  assert.match(text, /`crawl`/);
  assert.match(text, /maxPages 5/);
  assert.match(text, /"text"/);
  assert.match(text, /robots\.txt/);
  assert.ok(!text.includes("evaluate"), text);
});
