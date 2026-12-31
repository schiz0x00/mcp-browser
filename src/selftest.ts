// Minimal runnable self-check — node:test + node:assert, no framework, no
// new deps. Set env *before* importing config/browser/server: config.ts
// validates eagerly at import time and TS preserves source order for
// commonjs emit, so this runs ahead of the require() calls below.
import { scrubConfigEnv, documentedEnvNames } from "./test-env";
scrubConfigEnv();
process.env.API_KEY = "selftest-dummy-key-do-not-use-in-prod-0000";
process.env.RATE_LIMIT_MAX = "3";
process.env.RATE_LIMIT_WINDOW_MS = "150";
process.env.RATE_LIMIT_MAX_IPS = "5";
process.env.LOG_LEVEL = "silent";
// URL_ALLOWLIST intentionally left unset: config is a frozen singleton
// parsed once at import, so the scheme/IP checks below are exercised on
// their own; the allowlist suffix-match is a pure function tested in
// isolation (it doesn't read config directly, see hostAllowedBySuffix).

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  assertUrlAllowed,
  cdpConnectErrorMessage,
  cdpEndpointCandidates,
  checkUrlAllowed,
  DnsLookupGate,
  HostVerdictCoalescer,
  hostAllowedBySuffix,
  htmlToMarkdown,
  isBlockedAddress,
  looksTextLike,
  measureResponseSize,
  parseSnapshotRefs,
  pushBounded,
  readTextBodyForHar,
  safeFilename,
  scrubCookieHeaders,
  summarize,
  truncateText,
} from "./browser";
import {
  parseBool,
  parseInteger,
  parseApiKey,
  parseUrlAllowlist,
  normalizeAllowedHosts,
  normalizeAllowedOrigins,
  isKnownEnvName,
  configEnvNames,
} from "./config";
import { ENV_NAMES } from "./env-names";
import {
  boundRunSteps,
  buildHar,
  effectiveDialogPolicy,
  filterTraffic,
  globToRegexPattern,
  hasEmulationPatch,
  hasNetworkPatch,
  isAtBottom,
  isResponseMatch,
  isValidTimezoneId,
  mergeEmulation,
  NETWORK_PRESETS,
  normalizeElementText,
  parseStorageStateJson,
  parseUrlPattern,
  renderCsv,
  renderMarkdown,
  requestRuleApplies,
  resolveNetworkConditions,
  sanitizeDialogPolicy,
  scrollMode,
  shapeMetadata,
  shapeQueriedElement,
  shapeStorageEntries,
  shapeTable,
  storageOriginForUrl,
  toCdpNetworkConditions,
  validateRequestRule,
  validateStorageState,
} from "./analysis";
import {
  buildAnalyzeSiteTrafficPrompt,
  buildAuditSitePrompt,
  buildDebugPageErrorsPrompt,
  buildExtractPageContentPrompt,
  buildFillAndSubmitFormPrompt,
} from "./prompts";
import { redact, redactUrl, redactUrlsInText, scrubCredentialAssignments } from "./redact";
import { REDACT_PATHS } from "./logger";
import pino from "pino";
import { Writable } from "node:stream";
import { spawnSync } from "node:child_process";
import { join, sep } from "node:path";
import { rateLimited, rateBucketCount } from "./server";
import { cleanErrorMessage, stringifyEvaluateResult } from "./tools";

// --- assertUrlAllowed (SSRF guard) ------------------------------------------

test("assertUrlAllowed: accepts a public https URL (literal IP, no DNS needed)", async () => {
  // 1.1.1.1 is Cloudflare's resolver; a literal IP short-circuits dns.lookup
  // so this doesn't depend on real network access in CI.
  await assert.doesNotReject(() => assertUrlAllowed("https://1.1.1.1/"));
});

test("assertUrlAllowed: rejects non-http(s) schemes", async () => {
  await assert.rejects(() => assertUrlAllowed("file:///etc/passwd"), /scheme/i);
  await assert.rejects(() => assertUrlAllowed("javascript:alert(1)"), /scheme/i);
});

test("assertUrlAllowed: rejects loopback / private / link-local / metadata IPs", async () => {
  await assert.rejects(() => assertUrlAllowed("http://127.0.0.1/"), /blocked address/i);
  await assert.rejects(() => assertUrlAllowed("http://169.254.169.254/"), /blocked address/i); // cloud metadata
  await assert.rejects(() => assertUrlAllowed("http://10.0.0.5:9222/json"), /blocked address/i); // CDP-style internal
  await assert.rejects(() => assertUrlAllowed("http://[::1]/"), /blocked address/i);
});

test("hostAllowedBySuffix: rejects hosts outside the allowlist, accepts exact + subdomain matches", () => {
  const allowlist = ["example.com", "cloudflare.com"];
  assert.equal(hostAllowedBySuffix("8.8.8.8", allowlist), false);
  assert.equal(hostAllowedBySuffix("evil.example.com.attacker.net", allowlist), false);
  assert.equal(hostAllowedBySuffix("example.com", allowlist), true);
  assert.equal(hostAllowedBySuffix("api.example.com", allowlist), true);
  assert.equal(hostAllowedBySuffix("example.com", []), true); // empty allowlist = allow all
});

// --- checkUrlAllowed ----------------------------------------------------------
// Shared predicate behind both assertUrlAllowed (throws) and BrowserSession's
// context.route() handler (aborts mid-redirect-chain navigations) — tested
// directly here so the two call sites can't silently drift apart.

test("checkUrlAllowed: returns null (allowed) for a public URL, a reason string when blocked", async () => {
  assert.equal(await checkUrlAllowed("https://1.1.1.1/"), null);

  const blockedScheme = await checkUrlAllowed("file:///etc/passwd");
  assert.match(blockedScheme ?? "", /scheme/i);

  const blockedIp = await checkUrlAllowed("http://169.254.169.254/latest/meta-data/"); // cloud metadata
  assert.match(blockedIp ?? "", /blocked address/i);
});

test("assertUrlAllowed: throws exactly the reason checkUrlAllowed returns (can't drift apart)", async () => {
  const reason = await checkUrlAllowed("http://127.0.0.1/");
  await assert.rejects(
    () => assertUrlAllowed("http://127.0.0.1/"),
    (err: unknown) => err instanceof Error && err.message === reason
  );
});

// --- parseBool (config footgun: ALLOW_EVALUATE=1 / TRUST_PROXY=TRUE  silently false) ---

test("parseBool: accepts true/false in their common spellings, trims and lowercases", () => {
  for (const v of ["true", "TRUE", " True ", "1", "yes", "YES", "on"]) {
    assert.equal(parseBool(v), true, `expected ${JSON.stringify(v)} -> true`);
  }
  for (const v of ["false", "FALSE", " False ", "0", "no", "NO", "off"]) {
    assert.equal(parseBool(v), false, `expected ${JSON.stringify(v)} -> false`);
  }
});

test("parseBool: returns undefined (caller must fail fast) for anything else", () => {
  for (const v of ["", "truthy", "2", "yesnt", "maybe"]) {
    assert.equal(parseBool(v), undefined, `expected ${JSON.stringify(v)} -> undefined`);
  }
});

// --- traffic ring buffer bound ------------------------------------------------

test("pushBounded: caps the buffer and drops the oldest entry first", () => {
  const buf: number[] = [];
  for (let i = 0; i < 10; i++) pushBounded(buf, i, 5);
  assert.equal(buf.length, 5);
  assert.deepEqual(buf, [5, 6, 7, 8, 9]); // 0..4 evicted, oldest-first
});

// --- truncation helpers -------------------------------------------------------

test("truncateText: passes short text through unchanged", () => {
  assert.equal(truncateText("hello", 100), "hello");
});

test("truncateText: the result, marker included, fits the byte budget", () => {
  const big = "x".repeat(1000);
  const out = truncateText(big, 100);
  assert.ok(Buffer.byteLength(out, "utf8") <= 100, `got ${Buffer.byteLength(out, "utf8")} bytes`);
  assert.ok(out.startsWith("x".repeat(36)));
  assert.match(out, /showing 36 of 1000 bytes/);
  for (const cap of [64, 65, 100, 1024, 4096]) {
    assert.ok(Buffer.byteLength(truncateText("é".repeat(5000), cap), "utf8") <= cap, `cap ${cap}`);
  }
});

test("truncateText: never splits a multi-byte UTF-8 character", () => {
  // The cut for a 100-byte cap falls at byte 36, in the middle of the first
  // "é" (bytes 35-36): it must back up to byte 35.
  const text = "a".repeat(35) + "é".repeat(40);
  const out = truncateText(text, 100);
  const head = out.split("\n[...TRUNCATED")[0];
  assert.equal(head, "a".repeat(35));
  assert.ok(!head.includes("\ufffd"), "must not contain a UTF-8 replacement character");
  assert.match(out, /showing 35 of 115 bytes/);
});

// --- response size measurement policy (memory regression: response.body() ---
// --- read on every response, even video/large-asset ones) ------------------

test("looksTextLike: true for text/json/xml-ish content-types, false for binary media", () => {
  for (const ct of ["text/html; charset=utf-8", "application/json", "application/xml", "image/svg+xml"]) {
    assert.equal(looksTextLike(ct), true, `expected ${ct} -> text-like`);
  }
  for (const ct of ["video/mp4", "image/png", "font/woff2", "application/octet-stream", undefined]) {
    assert.equal(looksTextLike(ct), false, `expected ${ct} -> not text-like`);
  }
});

test("measureResponseSize: content-length wins, chunked reads are capped, non-text/event-stream never read", async () => {
  const stubResponse = (body: () => Promise<Buffer>) => ({ body }) as never;
  // content-length present: reported from the header, body never read.
  let read = false;
  const cl = await measureResponseSize(
    stubResponse(async () => {
      read = true;
      return Buffer.alloc(1);
    }),
    { "content-length": "42", "content-type": "application/json" }
  );
  assert.deepEqual(cl, { sizeBytes: 42, encodedSizeBytes: 42 });
  assert.equal(read, false);
  // Chunked text-like under the cap: both sizes from the one read.
  assert.deepEqual(
    await measureResponseSize(
      stubResponse(async () => Buffer.alloc(100)),
      { "content-type": "application/json" }
    ),
    { sizeBytes: 100, decodedSizeBytes: 100 }
  );
  // Chunked over the cap (default MAX_BODY_MEASURE_BYTES=262144): discarded.
  assert.deepEqual(
    await measureResponseSize(
      stubResponse(async () => Buffer.alloc(262145)),
      { "content-type": "text/plain" }
    ),
    {}
  );
  // Non-text-like and event-stream responses are never read at all.
  for (const ct of ["image/png", "text/event-stream"]) {
    read = false;
    const skipped = await measureResponseSize(
      stubResponse(async () => {
        read = true;
        return Buffer.alloc(1);
      }),
      { "content-type": ct }
    );
    assert.deepEqual(skipped, {}, ct);
    assert.equal(read, false, `${ct} must not be read`);
  }
  // A body that never settles reports unknown at the timeout bound.
  assert.deepEqual(
    await measureResponseSize(
      stubResponse(() => new Promise<Buffer>(() => {})),
      { "content-type": "text/plain" },
      20
    ),
    {}
  );
});

test("hostAllowedBySuffix: leading-dot entries match (helper normalizes both sides)", () => {
  assert.equal(hostAllowedBySuffix("api.example.com", [".example.com"]), true);
  assert.equal(hostAllowedBySuffix("example.com", ["..example.com.."]), true);
  assert.equal(hostAllowedBySuffix("other.example.org", [".example.com"]), false);
});

// --- rate limiter sliding window ----------------------------------------------

test("rateLimited: allows up to RATE_LIMIT_MAX, blocks the next, then resets after the window", async () => {
  const ip = "203.0.113.7-selftest";
  assert.equal(rateLimited(ip), false); // 1
  assert.equal(rateLimited(ip), false); // 2
  assert.equal(rateLimited(ip), false); // 3 (RATE_LIMIT_MAX=3)
  assert.equal(rateLimited(ip), true); // 4th in-window call is blocked

  await new Promise((resolve) => setTimeout(resolve, 200)); // > RATE_LIMIT_WINDOW_MS=150

  assert.equal(rateLimited(ip), false); // window has slid past the old hits
});

test("rateLimited with cost: a batch charge consumes its whole message count atomically", () => {
  // RATE_LIMIT_MAX=3 in this file: cost 2 fits, cost 2 more does not —
  // and a refused charge records nothing (the next single hit fits).
  const ip = "203.0.113.99-selftest-cost";
  assert.equal(rateLimited(ip, 2), false);
  assert.equal(rateLimited(ip, 2), true);
  assert.equal(rateLimited(ip, 1), false);
  assert.equal(rateLimited(ip, 1), true);
});

test("rateLimited: bucket map never exceeds RATE_LIMIT_MAX_IPS", () => {
  // RATE_LIMIT_MAX_IPS=5 (see header env override). Absolute bound, not a
  // delta off the pre-test count — robust to whatever other tests already
  // inserted, and to node:test's execution order.
  for (let i = 0; i < 20; i++) rateLimited(`cap-evict-ip-${i}`);
  assert.ok(rateBucketCount() <= 5, `expected size <= 5, got ${rateBucketCount()}`);
});

// --- resolved-address policy ---------------------------------------------------

test("isBlockedAddress: IPv4-mapped, IPv4-compatible and special-purpose IPv6 are blocked", () => {
  for (const addr of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::127.0.0.1", "::", "::1"]) {
    assert.equal(isBlockedAddress(addr, 6), true, addr);
  }
  for (const addr of [
    "fe80::1%eth0",
    "fd00::1",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "2001:0:4136:e378::1",
    "2001:2::1", // benchmarking 2001:2::/48
    "2001:2:0:ffff:ffff:ffff:ffff:ffff",
    "2001:20::1", // ORCHIDv2 2001:20::/28
    "2001:2f:ffff:ffff:ffff:ffff:ffff:ffff",
    "100::1",
    "3fff::1", // documentation 3fff::/20
    "3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff",
  ]) {
    assert.equal(isBlockedAddress(addr, 6), true, addr);
  }
});

test("isBlockedAddress: NAT64 and 6to4 are judged by the IPv4 address they embed", () => {
  // 64:ff9b::/96 is how every IPv4-only site looks on a DNS64 network, so
  // it must not be blocked wholesale.
  assert.equal(isBlockedAddress("64:ff9b::808:808", 6), false); // 8.8.8.8
  assert.equal(isBlockedAddress("64:ff9b::8.8.8.8", 6), false);
  assert.equal(isBlockedAddress("64:ff9b::7f00:1", 6), true); // 127.0.0.1
  assert.equal(isBlockedAddress("64:ff9b::a9fe:a9fe", 6), true); // 169.254.169.254
  assert.equal(isBlockedAddress("64:ff9b::10.0.0.1", 6), true);
  // Local-use NAT64 (/48) embeds the address elsewhere; blocked outright.
  assert.equal(isBlockedAddress("64:ff9b:1:7f00:1:0:808:808", 6), true);
  assert.equal(isBlockedAddress("2002:808:808::1", 6), false); // 6to4 of 8.8.8.8
  assert.equal(isBlockedAddress("2002:c0a8:101::1", 6), true); // 6to4 of 192.168.1.1
  // IPv4-translated ::ffff:0:0/96 is judged by its embedded IPv4 too.
  assert.equal(isBlockedAddress("::ffff:0:808:808", 6), false); // 8.8.8.8
  assert.equal(isBlockedAddress("::ffff:0:7f00:1", 6), true); // 127.0.0.1
  assert.equal(isBlockedAddress("::ffff:0:a00:1", 6), true); // 10.0.0.1
  // Just outside the documentation /20 neighbour passes.
  assert.equal(isBlockedAddress("3ffe::1", 6), false);
  assert.equal(isBlockedAddress("4000::1", 6), false);
});

test("isBlockedAddress: public addresses pass, garbage is blocked", () => {
  assert.equal(isBlockedAddress("1.1.1.1", 4), false);
  assert.equal(isBlockedAddress("2606:4700:4700::1111", 6), false);
  // Neighbours just outside the benchmarking/ORCHIDv2 prefixes pass.
  assert.equal(isBlockedAddress("2001:1::1", 6), false);
  assert.equal(isBlockedAddress("2001:3::1", 6), false);
  assert.equal(isBlockedAddress("2001:30::1", 6), false);
  assert.equal(isBlockedAddress("not-an-ip", 4), true);
  assert.equal(isBlockedAddress("not-an-ip", 6), true);
});

test("checkUrlAllowed: alternate spellings of loopback are still loopback", async () => {
  for (const url of [
    "http://2130706433/",
    "http://0x7f.1/",
    "http://127.1/",
    "http://[::ffff:127.0.0.1]/",
    "http://0/",
  ]) {
    assert.match((await checkUrlAllowed(url)) ?? "", /blocked address/i, url);
  }
});

// --- CDP endpoint resolution ----------------------------------------------------

test("cdpEndpointCandidates: a bare ws:// URL also tries http discovery; others are used as given", () => {
  assert.deepEqual(cdpEndpointCandidates("ws://127.0.0.1:9222"), ["ws://127.0.0.1:9222", "http://127.0.0.1:9222/"]);
  assert.deepEqual(cdpEndpointCandidates("wss://cdp.example/"), ["wss://cdp.example/", "https://cdp.example/"]);
  assert.deepEqual(cdpEndpointCandidates("http://127.0.0.1:9222"), ["http://127.0.0.1:9222"]);
  const full = "ws://127.0.0.1:9222/devtools/browser/abc";
  assert.deepEqual(cdpEndpointCandidates(full), [full]);
  assert.deepEqual(cdpEndpointCandidates("ws://host:9222/?token=t"), ["ws://host:9222/?token=t"]);
});

// --- small pure helpers ---------------------------------------------------------

test("parseInteger: digits only, honoring the minimum", () => {
  assert.equal(parseInteger("42"), 42);
  assert.equal(parseInteger(" 7 "), 7);
  assert.equal(parseInteger("0"), 0);
  assert.equal(parseInteger("0", 1), undefined);
  for (const bad of ["", "-1", "1.5", "1e3", "0x10", "ten", "99999999999999999999"]) {
    assert.equal(parseInteger(bad), undefined, JSON.stringify(bad));
  }
});

test("parseApiKey: surrounding whitespace is trimmed before the length/placeholder checks", () => {
  const key = "k".repeat(48);
  assert.equal(parseApiKey(`  ${key}  `), key);
  assert.equal(parseApiKey(key), key);
  assert.equal(parseApiKey(" ".repeat(40)), undefined, "a whitespace-only key can never be presented as a header");
  assert.equal(parseApiKey("short"), undefined);
  assert.equal(parseApiKey("change-me-to-a-long-random-string"), undefined);
  assert.equal(parseApiKey(undefined), undefined);
});

test("parseUrlAllowlist: entries normalizing to empty are invalid, brackets/dots/case normalized", () => {
  assert.equal(parseUrlAllowlist("."), undefined);
  assert.equal(parseUrlAllowlist(".."), undefined);
  assert.equal(parseUrlAllowlist("example.com,."), undefined);
  assert.equal(parseUrlAllowlist("[]"), undefined);
  assert.deepEqual(parseUrlAllowlist("Example.COM, [::1], sub.example.com."), [
    "example.com",
    "::1",
    "sub.example.com",
  ]);
  assert.deepEqual(parseUrlAllowlist(""), []);
  assert.deepEqual(parseUrlAllowlist(undefined), []);
  assert.deepEqual(parseUrlAllowlist("example.com,,.other.com"), ["example.com", "other.com"]);
  // Scheme/path/whitespace entries can never equal a hostname: invalid,
  // not silently deny-all.
  assert.equal(parseUrlAllowlist("https://example.com"), undefined);
  assert.equal(parseUrlAllowlist("example.com/path"), undefined);
  assert.equal(parseUrlAllowlist("example.com, bad entry.com"), undefined);
});

test("normalizeAllowedHosts/Origins: case and trailing dot/slash canonicalized for exact header matching", () => {
  assert.deepEqual(normalizeAllowedHosts(["EXAMPLE.COM.", "Api.Example.com"]), ["example.com", "api.example.com"]);
  // All surrounding dots strip (mirroring parseUrlAllowlist), and an entry
  // that normalizes to empty is invalid rather than silently dropped —
  // dropping it would disable the DNS-rebinding check entirely.
  assert.deepEqual(normalizeAllowedHosts([".example.com.", "example.org.."]), ["example.com", "example.org"]);
  assert.equal(normalizeAllowedHosts(["."]), undefined);
  assert.equal(normalizeAllowedHosts([".."]), undefined);
  assert.equal(normalizeAllowedHosts(["example.com", "."]), undefined);
  assert.deepEqual(normalizeAllowedHosts(["", "example.com"]), ["example.com"], "empty entries are ignored");
  assert.deepEqual(normalizeAllowedOrigins(["https://Example.COM/", "http://a.example:80"]), [
    "https://example.com",
    "http://a.example",
  ]);
});

test("safeFilename: always a single harmless path segment", () => {
  assert.equal(safeFilename("report.pdf"), "report.pdf");
  assert.equal(safeFilename("../../etc/passwd"), "__.._etc_passwd");
  assert.equal(safeFilename(".bashrc"), "_bashrc");
  assert.equal(safeFilename("a\u0000b\nc"), "a_b_c");
  assert.equal(safeFilename(""), "download");
  assert.equal(safeFilename("x".repeat(500)).length, 200);
  for (const name of ["../a", "a/b", "a\\b", "..\\..\\x", "..", "."]) {
    const safe = safeFilename(name);
    assert.ok(!/[\\/]/.test(safe) && !safe.startsWith("."), `${name} -> ${safe}`);
  }
});

test("scrubCookieHeaders: cookie headers are dropped unless cookies are allowed", () => {
  const headers = { "Set-Cookie": "sid=secret", cookie: "sid=secret", "content-type": "text/html" };
  const scrubbed = scrubCookieHeaders(headers, false);
  assert.equal(scrubbed["content-type"], "text/html");
  assert.ok(!JSON.stringify(scrubbed).includes("secret"));
  assert.match(scrubbed["Set-Cookie"], /REDACTED/);
  assert.equal(scrubCookieHeaders(headers, true), headers);
});

test("parseSnapshotRefs: collects main-frame and iframe refs", () => {
  const snapshot = [
    `- generic [active] [ref=e1]:`,
    `  - button "Go" [ref=e3]`,
    `  - iframe [ref=e6]:`,
    `    - button "Inner" [ref=f1e2] [cursor=pointer]`,
    `  - text: no ref here`,
  ].join("\n");
  assert.deepEqual([...parseSnapshotRefs(snapshot)].sort(), ["e1", "e3", "e6", "f1e2"]);

  // A page controls its accessible names; it must not be able to mint a
  // "ref" that is really selector syntax.
  const planted = `- button "[ref=e1,text=Delete] [ref=e2>>css=a] [ref=x]" [ref=e9]`;
  assert.deepEqual([...parseSnapshotRefs(planted)], ["e9"]);
});

test("htmlToMarkdown: keeps content, drops script/style/noscript source", () => {
  const md = htmlToMarkdown(
    `<style>.x{color:red}</style><script>var SECRET = 1;</script><h1>Title</h1>` +
      `<p>Some <a href="/t">link</a>.</p><noscript>enable js</noscript>`
  );
  assert.match(md, /^# Title/);
  assert.match(md, /\[link\]\(\/t\)/);
  assert.ok(!/SECRET|color:red|enable js/.test(md), md);
});

test("redactUrl / redact: credentials never reach a log line", () => {
  assert.equal(
    redactUrl("wss://user:hunter2@cdp.example/?token=abc&x=1"),
    "wss://REDACTED@cdp.example/?token=%5BREDACTED%5D&x=1"
  );
  // A bare username is usually a token.
  assert.equal(redactUrl("https://ghp_secret@github.com/x"), "https://REDACTED@github.com/x");
  assert.equal(redactUrl("not a url"), "not a url");
  const cb = redactUrl("https://app.example/cb?client_secret=s3&code=c0de&page=2#access_token=t0k");
  for (const leaked of ["s3", "c0de", "t0k"]) assert.ok(!cb.includes(leaked), cb);
  assert.ok(cb.includes("page=2"));
  assert.equal(redactUrl("https://app.example/docs?keyword=x#intro"), "https://app.example/docs?keyword=x#intro");
  assert.ok(!redactUrl("https://u:pw@%zz/?token=abc").includes("pw"));
  assert.ok(!redactUrl("https://%zz/?token=abc").includes("abc"));
  // Credentials nested inside a benign parameter's VALUE (a redirect
  // target carrying its own query) are scrubbed too — including the
  // percent-encoded and `;`-separated spellings.
  for (const nested of [
    "https://app.example/cb?next=/reset?code=NESTED1&mode=1",
    "https://app.example/?x=1;access_token=NESTED2",
    "https://app.example/?next=https%3A%2F%2Fidp.example%2Fcb%3Faccess_token%3DNESTED3",
    "https://app.example/cb?next=https://idp.example/cb?returnTo=/reset?code=NESTED4",
  ]) {
    const out = redactUrl(nested);
    assert.ok(!/NESTED[1-4]/.test(out), out);
    assert.ok(out.includes("[REDACTED]") || out.includes("%5BREDACTED%5D"), out);
  }
  // Double-encoded nested credentials: searchParams decodes one layer, so
  // the value reaching the scrubber still carries %3F/%3D as %253F/%253D —
  // those must be decoded (repeatedly) before the assignment pass.
  const doubleEncoded = redactUrl("https://app.example/cb?next=%25252Freset%25253Fcode%25253DSECRET");
  assert.ok(!doubleEncoded.includes("SECRET"), doubleEncoded);
  // A chain of nested redirect targets (~650 chars, 25 levels) must scrub
  // in linear time: scrubbing each level twice (probe + rebuild, URL pass
  // + assignment recursion) made this exponential and froze the event loop.
  let nestedChain = "https://x.example/?token=SECRET";
  for (let i = 0; i < 25; i++) nestedChain = `https://x.example/?next=${encodeURIComponent(nestedChain)}`;
  const chainStart = Date.now();
  const chainOut = redactUrl(nestedChain);
  assert.ok(Date.now() - chainStart < 2000, "nested redirect chain scrubbed promptly");
  assert.ok(!chainOut.includes("SECRET"), chainOut);

  const err = redact(new Error("failed (at https://a.example/?access_token=abc123)")) as {
    message: string;
    stack: string;
  };
  assert.ok(!err.message.includes("abc123"));
  assert.ok(!err.stack.includes("abc123"));
  assert.deepEqual(redact({ headers: { Authorization: "Bearer x", ok: "1" } }), {
    headers: { Authorization: "[REDACTED]", ok: "1" },
  });
  // Plain strings and null-prototype objects are covered too.
  assert.ok(!JSON.stringify(redact({ url: "https://x.example/?access_token=abc123" })).includes("abc123"));
  const bare = Object.assign(Object.create(null), { cookie: "sid=1" }) as Record<string, string>;
  assert.deepEqual(redact(bare), { cookie: "[REDACTED]" });
  // A throwing enumerable getter degrades to a placeholder for that key;
  // the logging path must never crash on odd input, and sibling keys
  // still redact normally.
  const hostile: Record<string, unknown> = { ok: "https://a.example/?token=abc" };
  Object.defineProperty(hostile, "boom", {
    enumerable: true,
    get(): unknown {
      throw new Error("getter exploded");
    },
  });
  assert.deepEqual(redact(hostile), { ok: "https://a.example/?token=%5BREDACTED%5D", boom: "[Unreadable]" });
});

test("scrubCredentialAssignments: bare fragments (no scheme URL) lose credential values", () => {
  // The registerTool error path: a validation error echoes the caller's
  // pattern verbatim, and `?token=…` here has no scheme for
  // redactUrlsInText to match.
  const out = scrubCredentialAssignments('Invalid regex "/x?token=BAREFRAGSECRET/z"');
  assert.ok(!out.includes("BAREFRAGSECRET"), out);
  assert.ok(out.includes("[REDACTED]"), out);
  assert.ok(!scrubCredentialAssignments("next=/cb?token=NESTEDBARE").includes("NESTEDBARE"));
  // A benign assignment whose value is itself a credential assignment
  // (`next=token=…`, the `=` rides inside the value charset).
  assert.ok(!scrubCredentialAssignments("next=token=NESTEDEQ").includes("NESTEDEQ"));
  // Double-encoded separators decode repeatedly until assignments appear.
  assert.ok(!scrubCredentialAssignments("next=%252Freset%253Fcode%253DSECRET").includes("SECRET"));
});

test("redactUrl: a password containing `@` is fully hidden when the URL cannot be parsed", () => {
  const password = "p@SECRET";
  // `new URL` rejects both: the port is out of range, or the host is invalid.
  const badPort = (pw: string) => `wss://user:${pw}@host.example:99999/x`;
  const badHost = `https://user:${password}@%zz/x`;
  assert.throws(() => new URL(badPort(password)));
  assert.throws(() => new URL(badHost));
  assert.equal(redactUrl(badPort(password)), "wss://REDACTED@host.example:99999/x");
  assert.equal(redactUrl(badHost), "https://REDACTED@%zz/x");
  assert.equal(redactUrl(badPort("a@b@SECRET")), "wss://REDACTED@host.example:99999/x");
  assert.equal(redactUrl(`${badPort(password)}?token=abc123`), "wss://REDACTED@host.example:99999/x?[REDACTED]");
  assert.equal(
    redactUrlsInText(`connect ${badPort(password)} failed`),
    "connect wss://REDACTED@host.example:99999/x failed"
  );
  // With no `/` before the query or fragment, an `@` in a value must not
  // stretch the userinfo match over the `?`/`#` and print what follows.
  for (const tail of ["?token=abc@SECRET", "#access_token=abc@SECRET"]) {
    const noPath = `wss://user:pw@host.example:99999${tail}`;
    assert.throws(() => new URL(noPath));
    assert.equal(redactUrl(noPath), "wss://REDACTED@host.example:99999?[REDACTED]");
    assert.equal(redactUrl(`https://user:pw@%zz${tail}`), "https://REDACTED@%zz?[REDACTED]");
    assert.equal(
      redactUrlsInText(`connect ${noPath} failed`),
      "connect wss://REDACTED@host.example:99999?[REDACTED] failed"
    );
  }
  // A password with `?` or `#` and no raw `@` is still hidden whole.
  for (const pw of ["p?SECRET", "p#SECRET"]) {
    assert.equal(redactUrl(badPort(pw)), "wss://REDACTED@host.example:99999/x");
  }
  // Nor may the match cross a later `?`/`#` to reach an `@` in a value, when
  // there is no `@` before the first one.
  for (const pw of ["p?w", "p#w"]) {
    const noPath = `wss://user:${pw}@host.example:99999?token=abc@SECRET`;
    assert.throws(() => new URL(noPath));
    assert.equal(redactUrl(noPath), "wss://REDACTED@host.example:99999?[REDACTED]");
    assert.equal(
      redactUrlsInText(`connect ${noPath} failed`),
      "connect wss://REDACTED@host.example:99999?[REDACTED] failed"
    );
  }
  const noUserinfo = "wss://host.example:99999?email=me@x.com#access_token=abc@SECRET";
  assert.throws(() => new URL(noUserinfo));
  assert.ok(!redactUrl(noUserinfo).includes("SECRET"), redactUrl(noUserinfo));
  // An `@` in the path only is not userinfo.
  assert.equal(redactUrl("https://host.example:99999/a@b"), "https://host.example:99999/a@b");
  // The same password in a URL that does parse.
  assert.equal(redactUrl(`https://user:${password}@host.example/`), "https://REDACTED@host.example/");
});

test("redactUrlsInText: credentials after a `)` or `'` inside the URL are still redacted", () => {
  const wiki = redactUrlsInText("failed (at https://en.wikipedia.org/wiki/Foo_(bar)?token=SECRET)");
  assert.ok(!wiki.includes("SECRET"), wiki);
  assert.match(wiki, /Foo_\(bar\)\?token=%5BREDACTED%5D\)$/);
  const quoted = redactUrlsInText("see https://h.example/?q=it's&token=SECRET end");
  assert.ok(!quoted.includes("SECRET"), quoted);
  // A URL wrapped in parens/quotes keeps its wrapper outside the redaction.
  const wrapped = redactUrlsInText("(at https://a.example/?access_token=abc123)");
  assert.ok(!wrapped.includes("abc123"), wrapped);
  assert.ok(wrapped.startsWith("(at https://a.example/?access_token="), wrapped);
  assert.ok(wrapped.endsWith(")"), wrapped);
});

test("redactUrlsInText: a URL ending in tens of thousands of closers stays correct (and linear)", () => {
  const tail = ")".repeat(50000);
  const out = redactUrlsInText(`failed https://h.example/x?token=SECRET${tail} end`);
  assert.ok(!out.includes("SECRET"), out.slice(0, 200));
  assert.ok(out.startsWith("failed https://h.example/x?token=%5BREDACTED%5D"), out.slice(0, 120));
  assert.ok(out.endsWith(`${tail} end`), "every trailing closer is restored as suffix");
  // Balanced closers inside the URL are kept, unmatched trailing ones trimmed.
  const balanced = redactUrlsInText("(at https://en.wikipedia.org/wiki/Foo_(bar))");
  assert.ok(balanced.endsWith("/Foo_(bar))"), balanced);
});

test("cdpConnectErrorMessage: endpoint credentials and later lines never surface", () => {
  const err = new Error(
    "browserType.connectOverCDP: Unexpected status 401 when connecting to https://user:hunter2@cdp.example:9222/?token=SECRET\nCall log:\n  - <ws preparing> ws://user:hunter2@cdp.example SECRET"
  );
  const message = cdpConnectErrorMessage(err);
  assert.ok(!message.includes("hunter2") && !message.includes("SECRET"), message);
  assert.match(message, /^Could not connect to the CDP backend: /);
  assert.ok(!message.includes("Call log"), message);
  // Secrets in the URL PATH or under unrecognized query names are likewise
  // never echoed: the whole endpoint is replaced by a constant.
  for (const raw of [
    "connect failed wss://cdp.example/PATHTOKEN/devtools/browser/x refused",
    "connect failed https://cdp.example/?access_key=QUERYSECRET refused",
    "connect failed https://cdp.example/?bearer=BEARERSECRET refused",
  ]) {
    const out = cdpConnectErrorMessage(new Error(raw));
    assert.ok(!/PATHTOKEN|QUERYSECRET|BEARERSECRET/.test(out), out);
    assert.ok(out.includes("[CDP endpoint redacted]"), out);
  }
});

test("HostVerdictCoalescer: concurrent checks share one lookup; blocked verdicts cache briefly, allowed never do", async () => {
  let calls = 0;
  let release: (reason: string | null) => void = () => {};
  const gate = new Promise<string | null>((resolve) => {
    release = resolve;
  });
  const coalescer = new HostVerdictCoalescer(async () => {
    calls++;
    return gate;
  });
  const first = coalescer.checkHost("http://a.example/", "a.example");
  const second = coalescer.checkHost("http://a.example/other", "a.example");
  release("blocked: private");
  assert.equal(await first, "blocked: private");
  assert.equal(await second, "blocked: private");
  assert.equal(calls, 1, "two concurrent verdicts cost one check");
  // Blocked verdict is cached: no new check within the TTL.
  assert.equal(await coalescer.checkHost("http://a.example/x", "a.example"), "blocked: private");
  assert.equal(calls, 1);

  let allowedCalls = 0;
  const allowed = new HostVerdictCoalescer(async () => {
    allowedCalls++;
    return null;
  });
  assert.equal(await allowed.checkHost("http://b.example/", "b.example"), null);
  assert.equal(await allowed.checkHost("http://b.example/", "b.example"), null);
  assert.equal(allowedCalls, 2, "allowed verdicts are never banked by the coalescer");
});

test("HostVerdictCoalescer: a scheme rejection is never cached under the host key", async () => {
  const coalescer = new HostVerdictCoalescer(async (rawUrl) =>
    rawUrl.startsWith("ftp:") ? "URL scheme not allowed: ftp:" : null
  );
  assert.equal(await coalescer.checkHost("ftp://cdn.example:21/x", "cdn.example:21"), "URL scheme not allowed: ftp:");
  // Same host:port over http is judged on its own merits, not the ftp verdict.
  assert.equal(await coalescer.checkHost("http://cdn.example:21/", "cdn.example:21"), null);
});

test("HostVerdictCoalescer: a transient DNS failure is not cached as a block", async () => {
  let calls = 0;
  const coalescer = new HostVerdictCoalescer(async () => {
    calls++;
    return calls === 1 ? "DNS resolution failed for host: a.example" : null;
  });
  assert.equal(
    await coalescer.checkHost("http://a.example/", "a.example"),
    "DNS resolution failed for host: a.example"
  );
  // Not cached: the next check is judged afresh (and now allows).
  assert.equal(await coalescer.checkHost("http://a.example/", "a.example"), null);
  assert.equal(calls, 2);
});

test("DnsLookupGate: excess acquires queue FIFO instead of failing, and time out fail-closed", async () => {
  const gate = new DnsLookupGate(2, 1000);
  await gate.acquire();
  await gate.acquire();
  const order: string[] = [];
  const third = gate.acquire().then(() => order.push("third"));
  const fourth = gate.acquire().then(() => order.push("fourth"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, [], "queued acquires wait for a release");
  gate.release();
  await third;
  assert.deepEqual(order, ["third"], "the oldest waiter takes the released slot");
  gate.release();
  await fourth;
  assert.deepEqual(order, ["third", "fourth"], "FIFO");
  gate.release();
  gate.release();

  const impatient = new DnsLookupGate(1, 20);
  await impatient.acquire();
  await assert.rejects(impatient.acquire(), /queue timed out/);
  impatient.release();
  await impatient.acquire(); // the slot is usable again after release
  impatient.release();
});

test("redact: cyclic structures yield a placeholder instead of overflowing the stack", () => {
  const cyclic: Record<string, unknown> = { url: "https://a.example/?token=abc123" };
  cyclic.self = cyclic;
  const list: unknown[] = [1, cyclic];
  (cyclic as { list?: unknown }).list = list;
  const out = redact(cyclic) as { list: unknown[] };
  assert.ok(!JSON.stringify(out).includes("abc123"), JSON.stringify(out));
  assert.ok(JSON.stringify(out).includes("[Circular]"), JSON.stringify(out));
  // A "__proto__" key survives as data.
  const protoKeyed = redact(Object.fromEntries([["__proto__", "v"]])) as Record<string, unknown>;
  assert.equal(Object.hasOwn(protoKeyed, "__proto__"), true);
  assert.equal(protoKeyed["__proto__"], "v");
});

test("redact: a shared (DAG) sub-object is processed once, not per reference", () => {
  // Depth-25 doubling DAG: without memoization this is ~2^25 copies.
  let node: Record<string, unknown> = { leaf: "https://a.example/?token=abc" };
  for (let i = 0; i < 25; i++) node = { left: node, right: node };
  const out = redact(node) as { left: unknown; right: unknown };
  assert.equal(out.left, out.right, "the shared sub-object redacts to one shared copy");
  let cursor: { left?: unknown; leaf?: string } = out;
  for (let i = 0; i < 25; i++) cursor = cursor.left as { left?: unknown; leaf?: string };
  assert.ok(!(cursor.leaf ?? "").includes("token=abc"), "credentials redacted in the shared copy");
});

test("logger REDACT_PATHS: top-level and capitalised sensitive keys are censored", async () => {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const log = pino({ level: "info", redact: { paths: REDACT_PATHS, censor: "[REDACTED]" } }, stream);
  const secret = "Bearer TOPLEVELSECRET";
  log.info({ authorization: secret }, "top-level lower");
  log.info({ Authorization: secret }, "top-level capitalised");
  log.info({ headers: { Authorization: secret, Cookie: "sid=TOPSECRET" } }, "nested capitalised");
  log.info({ headers: { "x-api-key": "KEYSECRET" } }, "nested lower");
  const finished = new Promise<void>((resolve) => stream.on("finish", resolve));
  stream.end();
  await finished;
  const output = chunks.join("");
  for (const leaked of ["TOPLEVELSECRET", "TOPSECRET", "KEYSECRET"]) {
    assert.ok(!output.includes(leaked), `logger leaked ${leaked}: ${output}`);
  }
  assert.match(output, /\[REDACTED\]/);
});

test("production logger wiring: the exported logger itself censors structured secrets", () => {
  // The test above builds its own pino with REDACT_PATHS; this one spawns
  // a child running the REAL logger module, so dropping the `redact`
  // option (or changing the censor) in logger.ts fails here.
  const script = `
    const { logger } = require(${JSON.stringify(join(__dirname, "logger.js"))});
    logger.info({ authorization: "Bearer PRODSECRET1" }, "top");
    logger.info({ headers: { Authorization: "Bearer PRODSECRET2", Cookie: "sid=PRODSECRET3" } }, "nested");
  `;
  // Logs go to stderr (fd 2, synchronous) in both transports now, so the
  // child's stderr is captured alongside stdout.
  const spawned = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      LOG_LEVEL: "info",
      MCP_TRANSPORT: "http",
      API_KEY: "selftest-dummy-key-do-not-use-in-prod-0000",
    },
  });
  assert.equal(spawned.status, 0, spawned.stderr);
  const output = `${spawned.stdout}${spawned.stderr}`;
  for (const leaked of ["PRODSECRET1", "PRODSECRET2", "PRODSECRET3"]) {
    assert.ok(!output.includes(leaked), `production logger leaked ${leaked}: ${output}`);
  }
  assert.match(output, /\[REDACTED\]/);
});

test("readTextBodyForHar: falls back to the live response content-type when the entry has none yet", async () => {
  // Deterministic version of the har-timing race: the entry has a status
  // but no mimeType (headers still in flight in the response listener),
  // and the stubbed live response says JSON. Removing the live-headers
  // fallback makes this return no body.
  const stubResponse = {
    headers: () => ({ "content-type": "application/json" }),
    body: async () => Buffer.from('{"ok":true}', "utf8"),
  };
  const result = await readTextBodyForHar(stubResponse as never, { status: 200 });
  assert.equal(result.mimeType, "application/json");
  assert.equal(result.bodyText, '{"ok":true}');
  assert.equal(result.decodedSizeBytes, 11);
  // Event streams never settle a body read and are skipped outright.
  const eventStream = await readTextBodyForHar(
    {
      headers: () => ({ "content-type": "text/event-stream" }),
      body: async () => Buffer.from("data: x\n\n"),
    } as never,
    { status: 200 }
  );
  assert.equal(eventStream.bodyText, undefined);
});

test("summarize: aggregates by type/status and flags a partial byte total", () => {
  const base = { method: "GET", requestHeaders: {}, startedAt: 0, urlTruncated: false };
  const summary = summarize([
    {
      ...base,
      id: 1,
      url: "https://a.example/",
      resourceType: "document",
      status: 200,
      sizeBytes: 100,
      postBodyTruncated: false,
    },
    { ...base, id: 2, url: "https://b.example/x.js", resourceType: "script", status: 200, postBodyTruncated: false },
    {
      ...base,
      id: 3,
      url: "https://a.example/y",
      resourceType: "fetch",
      failure: "net::ERR_FAILED",
      postBodyTruncated: false,
    },
  ]);
  assert.equal(summary.totalRequests, 3);
  assert.deepEqual(summary.byStatus, { "200": 2 });
  assert.deepEqual(summary.domains, ["a.example", "b.example"]);
  assert.equal(summary.totalBytes, 100);
  assert.equal(summary.totalBytesIsPartial, true);
  assert.equal(summary.failures.length, 1);
});

// --- hostname resolution (the realistic SSRF case: a name, not a literal) -------

test("checkUrlAllowed: every address a hostname resolves to must be allowed", async () => {
  const resolver = (addresses: [string, number][]) => async () =>
    addresses.map(([address, family]) => ({ address, family }));
  const check = (addresses: [string, number][]) => checkUrlAllowed("http://some-host.example/", resolver(addresses));

  assert.equal(await check([["93.184.216.34", 4]]), null);
  assert.match((await check([["10.0.0.7", 4]])) ?? "", /blocked address: 10\.0\.0\.7/);
  // One private address among public ones is enough: the browser may pick it.
  assert.match(
    (await check([
      ["93.184.216.34", 4],
      ["169.254.169.254", 4],
    ])) ?? "",
    /blocked address: 169\.254\.169\.254/
  );
  assert.match(
    (await check([
      ["2606:4700:4700::1111", 6],
      ["::1", 6],
    ])) ?? "",
    /blocked address/
  );
  assert.match((await check([])) ?? "", /DNS resolution failed/);
  const failing = async () => {
    throw new Error("ENOTFOUND");
  };
  assert.match((await checkUrlAllowed("http://nope.invalid/", failing)) ?? "", /DNS resolution failed/);
});

test("checkUrlAllowed: 'localhost' is resolved, not special-cased, and blocked", async () => {
  // Through the real resolver once (every system maps localhost to loopback)...
  assert.match((await checkUrlAllowed("http://localhost:9222/json/version")) ?? "", /blocked address/);
  // ...and deterministically, including the fully-qualified spelling.
  const loopback = async () => [{ address: "127.0.0.1", family: 4 }];
  assert.match((await checkUrlAllowed("http://localhost./", loopback)) ?? "", /blocked address/);
});

test("every variable config.ts reads is documented in .env.example", () => {
  const documented = new Set(documentedEnvNames());
  const undocumented = configEnvNames().filter((name) => !documented.has(name));
  assert.deepEqual(undocumented, [], "add these to .env.example (and the README variable table)");
});

test("env-names.ts lists exactly the variables config.ts reads", () => {
  assert.deepEqual([...ENV_NAMES].sort(), configEnvNames());
});

test("every variable the server reads from process.env is documented in .env.example", () => {
  // Literal accesses only; config.ts's read(name) calls are covered above.
  const src = join(__dirname, "..", "src");
  const notServer = ["selftest.ts", "test-env.ts", "gen-tool-docs.ts"];
  const names = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    if (file.startsWith(`e2e${sep}`) || notServer.includes(file)) continue;
    const text = readFileSync(join(src, file), "utf8");
    for (const m of text.matchAll(/process\.env(?:\.(\w+)|\[(["'])(\w+)\2\])/g)) names.add(m[1] ?? m[3]);
  }
  // Guards against a broken path or pattern passing by finding nothing.
  for (const name of ["OTEL_EXPORTER_OTLP_ENDPOINT", "API_KEY"]) assert.ok(names.has(name), `scan missed ${name}`);
  const documented = new Set(documentedEnvNames());
  const undocumented = [...names].filter((name) => !documented.has(name)).sort();
  assert.deepEqual(undocumented, [], `add to .env.example with a short explanation: ${undocumented.join(", ")}`);
});

test("hostAllowedBySuffix: a trailing dot is the same host", () => {
  assert.equal(hostAllowedBySuffix("example.com.", ["example.com"]), true);
  assert.equal(hostAllowedBySuffix("API.Example.com.", ["example.com"]), true);
  assert.equal(hostAllowedBySuffix("notexample.com.", ["example.com"]), false);
});

test("hostAllowedBySuffix: IPv6 brackets (as in URL.hostname) match a bare configured literal, and vice versa", () => {
  assert.equal(hostAllowedBySuffix("[::1]", ["::1"]), true);
  assert.equal(hostAllowedBySuffix("[::1]", ["[::1]"]), true);
  assert.equal(hostAllowedBySuffix("[2001:db8::1]", ["2001:db8::1"]), true);
  assert.equal(hostAllowedBySuffix("[::1]", ["::2"]), false);
});

test("safeFilename: capped by bytes, on a character boundary", () => {
  const name = safeFilename("é".repeat(300));
  assert.ok(Buffer.byteLength(name, "utf8") <= 200);
  assert.ok(!name.includes("\ufffd"));
  assert.equal(safeFilename("😀".repeat(100)).includes("\ufffd"), false);
});

test("isKnownEnvName: config variables and deployment variables, nothing else", () => {
  for (const name of [
    "API_KEY",
    "CDP_URL",
    "URL_ALLOWLIST",
    "MAX_TABS",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "DOMAIN",
    "CADDY_IMAGE",
  ]) {
    assert.equal(isKnownEnvName(name), true, name);
  }
  for (const name of ["URL_ALLOWLISTS", "url_allowlist", "ALLOW_EVAL", "PATH", "123"]) {
    assert.equal(isKnownEnvName(name), false, name);
  }
  // External names are enumerated exactly: pattern lookalikes (a typo'd or
  // invented *_IMAGE / OTEL_* key) are unknown, never silently accepted.
  for (const name of [
    "OBSCURA_IMAGE",
    "OBSCURA_DIGEST",
    "CLOAKBROWSER_IMAGE",
    "CLOAKBROWSER_DIGEST",
    "CADDY_DIGEST",
    "MCP_A_PORT",
    "MCP_B_PORT",
    "ACME_EMAIL",
  ]) {
    assert.equal(isKnownEnvName(name), true, name);
  }
  for (const name of ["OBSURA_IMAGE", "FOO_IMAGE", "FOO_DIGEST", "OTEL_EXPORTER_OTLP_ENDPOIN", "OTEL_WHATEVER"]) {
    assert.equal(isKnownEnvName(name), false, name);
  }
});

// --- analysis: dialog policy --------------------------------------------------

test("effectiveDialogPolicy: standing policy, one-shot consumption, beforeunload always accepted", () => {
  const base = { action: "dismiss" } as const;
  const once = { action: "accept", promptText: "ada" } as const;

  // No one-shot pending: the standing policy answers, nothing consumed.
  assert.deepEqual(effectiveDialogPolicy(base, undefined, "confirm"), { policy: base, consumeOnce: false });
  // A pending one-shot answers the next dialog and is consumed by it.
  assert.deepEqual(effectiveDialogPolicy(base, once, "prompt"), { policy: once, consumeOnce: true });
  // beforeunload is accepted even under a dismiss policy, and does not
  // spend a pending one-shot meant for the next user dialog.
  assert.deepEqual(effectiveDialogPolicy(base, once, "beforeunload"), {
    policy: { action: "accept" },
    consumeOnce: false,
  });
  assert.deepEqual(effectiveDialogPolicy({ action: "accept" }, undefined, "beforeunload"), {
    policy: { action: "accept" },
    consumeOnce: false,
  });
});

test("sanitizeDialogPolicy: prompt text only survives an accept", () => {
  assert.deepEqual(sanitizeDialogPolicy("accept", "ada"), { action: "accept", promptText: "ada" });
  assert.deepEqual(sanitizeDialogPolicy("accept"), { action: "accept" });
  assert.deepEqual(sanitizeDialogPolicy("dismiss", "ada"), { action: "dismiss" });
});

// --- analysis: scroll -----------------------------------------------------------

test("scrollMode: exactly one of ref / to / delta (both deltas together are one mode)", () => {
  assert.equal(scrollMode({ ref: "e1" }), "ref");
  assert.equal(scrollMode({ to: "bottom" }), "to");
  assert.equal(scrollMode({ deltaY: 100 }), "delta");
  assert.equal(scrollMode({ deltaX: -5, deltaY: 5 }), "delta");
  assert.throws(() => scrollMode({}), /exactly one/);
  assert.throws(() => scrollMode({ ref: "e1", to: "top" }), /exactly one/);
  assert.throws(() => scrollMode({ to: "top", deltaY: 1 }), /exactly one/);
  assert.throws(() => scrollMode({ ref: "e1", deltaX: 1 }), /exactly one/);
});

test("isAtBottom: within a pixel of the end, not before", () => {
  assert.equal(isAtBottom(0, 720, 720), true, "a page no taller than the viewport is at its bottom");
  assert.equal(isAtBottom(280, 720, 1000), true);
  assert.equal(isAtBottom(279, 720, 1000), true, "one pixel short still counts (sub-pixel scrolling)");
  assert.equal(isAtBottom(200, 720, 1000), false);
  assert.equal(isAtBottom(0, 720, 5000), false);
});

// --- analysis: emulation --------------------------------------------------------

test("mergeEmulation: given fields replace, others keep their values, reset clears all", () => {
  const current = { colorScheme: "dark" as const, timezoneId: "UTC", viewport: { width: 400, height: 300 } };
  const merged = mergeEmulation(current, { viewport: { width: 800, height: 600 } });
  assert.deepEqual(merged, { colorScheme: "dark", timezoneId: "UTC", viewport: { width: 800, height: 600 } });
  // The patch does not mutate what it was merged into.
  assert.deepEqual(current.viewport, { width: 400, height: 300 });
  assert.deepEqual(mergeEmulation(current, {}), current, "an empty patch changes nothing");
  assert.deepEqual(mergeEmulation(current, { reset: true }), {}, "reset clears every override");
  assert.deepEqual(
    mergeEmulation(current, { reset: true, colorScheme: "light", viewport: { width: 1, height: 2 } }),
    { colorScheme: "light", viewport: { width: 1, height: 2 } },
    "fields given alongside reset apply on top of the cleared state"
  );
  assert.deepEqual(mergeEmulation(current, { reset: false }), current, "reset:false alone changes nothing");
  assert.deepEqual(mergeEmulation({}, { geolocation: { latitude: 1, longitude: 2 } }), {
    geolocation: { latitude: 1, longitude: 2 },
  });
});

test("isValidTimezoneId: recognises real zones, rejects unknown ones (CDP silently accepts those)", () => {
  for (const good of ["UTC", "Europe/London", "America/New_York", "America/Argentina/Buenos_Aires", "Asia/Tokyo"]) {
    assert.equal(isValidTimezoneId(good), true, good);
  }
  for (const bad of ["Not/AZone", "Mars/Olympus_Mons", "", "New York", "UTC+5"]) {
    assert.equal(isValidTimezoneId(bad), false, JSON.stringify(bad));
  }
});

test("hasEmulationPatch: a field or a reset is required; reset:false alone is nothing", () => {
  assert.equal(hasEmulationPatch({}), false);
  assert.equal(hasEmulationPatch({ reset: false }), false);
  assert.equal(hasEmulationPatch({ reset: true }), true);
  assert.equal(hasEmulationPatch({ colorScheme: "dark" }), true);
  assert.equal(hasEmulationPatch({ viewport: { width: 400, height: 300 } }), true);
  assert.equal(hasEmulationPatch({ geolocation: { latitude: 0, longitude: 0 } }), true);
});

// --- analysis: query shaping ------------------------------------------------------

test("normalizeElementText: collapses whitespace, trims, caps at 500 chars on a boundary", () => {
  assert.equal(normalizeElementText("  Beta \n\t link  "), "Beta link");
  const long = normalizeElementText("é".repeat(600));
  assert.equal(Array.from(long).length, 500);
  assert.ok(!long.includes("�"));
  assert.equal(normalizeElementText(""), "");
});

test("shapeQueriedElement: caps every page-controlled field and keeps href/src only when present", () => {
  const shaped = shapeQueriedElement(
    {
      tag: "a",
      text: "  hello   world  ",
      visible: true,
      attributes: { "data-kind": "x".repeat(2000) },
      href: `https://example.com/${"y".repeat(5000)}`,
    },
    3
  );
  assert.equal(shaped.index, 3);
  assert.equal(shaped.text, "hello world");
  assert.equal(shaped.attributes["data-kind"].length, 1024);
  assert.equal(shaped.href?.length, 4096);
  assert.ok(!("src" in shaped));

  const bare = shapeQueriedElement({ tag: "div", text: "hi", visible: false, attributes: {} }, 0);
  assert.deepEqual(bare, { index: 0, tag: "div", text: "hi", visible: false, attributes: {} });
});

// --- analysis: traffic filters --------------------------------------------------

test("filterTraffic: url/resource/method/status/failure/since/mime filters compose, case-insensitively where apt", () => {
  const entries = [
    {
      id: 1,
      method: "GET",
      url: "https://a.example/doc",
      resourceType: "document",
      status: 200,
      mimeType: "text/html",
    },
    {
      id: 2,
      method: "POST",
      url: "https://a.example/api",
      resourceType: "fetch",
      status: 201,
      mimeType: "application/json",
    },
    {
      id: 3,
      method: "GET",
      url: "https://a.example/img.png",
      resourceType: "image",
      status: 404,
      mimeType: "image/png",
    },
    { id: 4, method: "GET", url: "https://b.example/xhr", resourceType: "xhr", failure: "net::ERR_FAILED" },
  ];
  const ids = (filter: Parameters<typeof filterTraffic>[1]) => filterTraffic(entries, filter).map((e) => e.id);
  assert.deepEqual(ids({}), [1, 2, 3, 4]);
  assert.deepEqual(ids({ urlContains: "/api" }), [2]);
  assert.deepEqual(ids({ resourceType: "fetch" }), [2]);
  assert.deepEqual(ids({ method: "get" }), [1, 3, 4], "method match is case-insensitive");
  assert.deepEqual(ids({ statusMin: 200, statusMax: 299 }), [1, 2]);
  assert.deepEqual(ids({ statusMin: 400 }), [3], "an entry with no status never matches a status bound");
  assert.deepEqual(ids({ failedOnly: true }), [3, 4], "failed = request failure or status >= 400");
  assert.deepEqual(ids({ sinceId: 2 }), [3, 4]);
  assert.deepEqual(ids({ mimeContains: "JSON" }), [2], "MIME match is case-insensitive");
  assert.deepEqual(ids({ method: "GET", statusMin: 200, statusMax: 299, sinceId: 0 }), [1]);
  assert.throws(
    () => filterTraffic(entries, { statusMin: 300, statusMax: 200 }),
    /statusMin \(300\) must be <= statusMax \(200\)/
  );
});

test("isResponseMatch: a completed response after sinceId, matching url/method/status", () => {
  const entry = { id: 5, method: "GET", url: "https://a.example/api/item", resourceType: "fetch", status: 200 };
  assert.equal(isResponseMatch(entry, { urlContains: "/api/item" }), true);
  assert.equal(isResponseMatch(entry, { urlContains: "/api/item", sinceId: 5 }), false, "id must be > sinceId");
  assert.equal(isResponseMatch(entry, { urlContains: "/api/item", sinceId: 4, method: "get", status: 200 }), true);
  assert.equal(isResponseMatch(entry, { urlContains: "/api/item", status: 201 }), false);
  assert.equal(isResponseMatch(entry, { urlContains: "/other" }), false);
  assert.equal(
    isResponseMatch({ ...entry, status: undefined }, { urlContains: "/api/item" }),
    false,
    "no response yet (or failed) never matches"
  );
});

// --- analysis: run_steps bounding -----------------------------------------------

test("boundRunSteps: fits the cap by truncating the largest step result first, staying valid JSON", () => {
  const payload = {
    completed: 2,
    failed: 1,
    results: [
      { index: 0, tool: "extract_text", ok: true, result: "x".repeat(5000), durationMs: 3 },
      { index: 1, tool: "wait_for_text", ok: true, result: "small", durationMs: 1 },
      { index: 2, tool: "click", ok: false, error: "e".repeat(2000), durationMs: 5 },
    ],
  };
  const bounded = boundRunSteps(payload, 600);
  const serialized = JSON.stringify(bounded, null, 2);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= 600, `got ${Buffer.byteLength(serialized, "utf8")} bytes`);
  assert.doesNotThrow(() => JSON.parse(serialized));
  assert.equal(bounded.results[1].result, "small", "the smallest result is left alone — largest first");
  assert.match(String(bounded.results[0].result), /\[\.\.\.truncated\.\.\.\]$/);
  assert.ok(String(bounded.results[0].result).length < 500);
  assert.match(String(bounded.results[2].error), /truncated/);
  assert.equal(String(payload.results[0].result).length, 5000, "the input payload is not mutated");
});

test("boundRunSteps: a structured result becomes a truncated preview object", () => {
  const payload = {
    completed: 1,
    failed: 0,
    results: [{ index: 0, tool: "get_traffic", ok: true, result: { blob: "y".repeat(5000) }, durationMs: 2 }],
  };
  const bounded = boundRunSteps(payload, 400);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded, null, 2), "utf8") <= 400);
  const result = bounded.results[0].result as { truncated: boolean; preview: string };
  assert.equal(result.truncated, true);
  assert.equal(typeof result.preview, "string");
  assert.ok(result.preview.length < 5000);
});

test("boundRunSteps: halving never splits a surrogate pair", () => {
  // 20 a's + one astral char + 20 b's = 42 UTF-16 units, 41 code points:
  // halving by UTF-16 index (the old code) keeps 21 units — the emoji's
  // lone high surrogate. Halving by code points keeps 20 whole code points.
  const result = "a".repeat(20) + "\u{1F600}" + "b".repeat(20);
  const payload = {
    completed: 1,
    failed: 0,
    results: [{ index: 0, tool: "extract_text", ok: true, result, durationMs: 1 }],
  };
  const full = Buffer.byteLength(JSON.stringify(payload, null, 2), "utf8");
  const bounded = boundRunSteps(payload, full - 1);
  const shortened = String(bounded.results[0].result);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(shortened), shortened);
  assert.match(shortened, /\[\.\.\.truncated\.\.\.\]$/);
});

test("shapeStorageEntries: a __proto__/toString key is data, selected or not", () => {
  const entries = Object.fromEntries([
    ["__proto__", "proto-value"],
    ["toString", "ts-value"],
    ["normal", "n"],
  ]);
  const all = shapeStorageEntries(entries, {});
  assert.equal(Object.hasOwn(all.entries, "__proto__"), true);
  assert.equal(all.entries["__proto__"], "proto-value");
  assert.equal(all.entries["toString"], "ts-value");
  const selected = shapeStorageEntries(entries, { key: "__proto__" });
  assert.equal(selected.entries["__proto__"], "proto-value");
  assert.equal(selected.total, 1);
  const missingProto = shapeStorageEntries({ normal: "n" }, { key: "toString" });
  assert.deepEqual(missingProto, { entries: {}, total: 0, truncated: false });
});

// --- analysis: metadata shaping ---------------------------------------------------

test("shapeMetadata: caps strings and lists, parses JSON-LD, counts invalid blocks, bounds total JSON-LD size", () => {
  const shaped = shapeMetadata({
    url: `https://example.com/${"u".repeat(600)}`,
    title: "  Title  ",
    description: null,
    canonical: "/relative",
    lang: "en",
    charset: "utf-8",
    robots: null,
    openGraph: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, "v".repeat(600)])),
    twitter: { card: "summary" },
    jsonLdBlocks: [
      JSON.stringify({ "@type": "WebSite" }),
      "{not json",
      JSON.stringify({ blob: "z".repeat(70000) }), // busts the total-size budget on its own
      JSON.stringify({ after: true }), // never reached: collection stopped at the budget
    ],
    feeds: [{ href: "https://example.com/feed.xml", type: "application/rss+xml", title: null }],
    icons: ["https://example.com/i.png"],
    headings: [
      { level: 1, text: "  Main   heading " },
      { level: 9, text: "x".repeat(600) },
    ],
  });
  assert.equal(Array.from(shaped.url).length, 500);
  assert.equal(shaped.description, null);
  assert.equal(shaped.robots, null);
  assert.equal(Object.keys(shaped.openGraph).length, 50, "OG keys are bounded");
  assert.equal(shaped.openGraph.k0.length, 500);
  assert.deepEqual(shaped.twitter, { card: "summary" });
  assert.deepEqual(shaped.jsonLd, [{ "@type": "WebSite" }]);
  assert.equal(shaped.jsonLdErrors, 1);
  assert.deepEqual(shaped.feeds, [{ href: "https://example.com/feed.xml", type: "application/rss+xml", title: "" }]);
  assert.deepEqual(shaped.headings[0], { level: 1, text: "Main heading" });
  assert.equal(shaped.headings[1].level, 6, "heading levels clamp to 1-6");
  assert.equal(Array.from(shaped.headings[1].text).length, 500);
});

test("shapeMetadata: __proto__ keys survive, and JSON-LD strings are capped per-field like every other string", () => {
  const shaped = shapeMetadata({
    url: "https://example.com/",
    title: "t",
    openGraph: Object.fromEntries([
      ["__proto__", "og-value"],
      ["title", "Og"],
    ]),
    twitter: {},
    jsonLdBlocks: [
      JSON.stringify({ description: "d".repeat(10000), nested: { list: ["x".repeat(3000)] }, ["__proto__"]: "kept" }),
    ],
    feeds: [],
    icons: [],
    headings: [],
  });
  assert.equal(Object.hasOwn(shaped.openGraph, "__proto__"), true);
  assert.equal(shaped.openGraph["__proto__"], "og-value");
  const block = shaped.jsonLd[0] as { description: string; nested: { list: string[] } };
  assert.equal(Array.from(block.description).length, 500);
  assert.equal(Array.from(block.nested.list[0]).length, 500);
  assert.equal(Object.hasOwn(block, "__proto__"), true);
});

test("shapeQueriedElement: a __proto__ attribute name is kept as data", () => {
  const shaped = shapeQueriedElement(
    { tag: "a", text: "t", visible: true, attributes: Object.fromEntries([["__proto__", "v"]]) },
    0
  );
  assert.equal(Object.hasOwn(shaped.attributes, "__proto__"), true);
  assert.equal(shaped.attributes["__proto__"], "v");
});

// --- analysis: tables ---------------------------------------------------------------

test("shapeTable: normalizes and caps cells, slices rows, flags truncation", () => {
  const shaped = shapeTable(
    {
      headers: ["  Name ", "City"],
      rows: [
        ["  Alice   Smith ", "y".repeat(600)],
        ["Bob", "Paris"],
      ],
      totalRows: 9,
    },
    1
  );
  assert.deepEqual(shaped.headers, ["Name", "City"]);
  assert.deepEqual(shaped.rows, [["Alice Smith", "y".repeat(500)]]);
  assert.equal(shaped.totalRows, 9);
  assert.equal(shaped.truncated, true);

  // Column cap: a 20,000-column row is cut to 100 BEFORE cell shaping,
  // and the cut is reported even when every row fits maxRows.
  const wide = shapeTable(
    {
      headers: Array.from({ length: 20000 }, (_, i) => `h${i}`),
      rows: [Array.from({ length: 20000 }, () => "x".repeat(600))],
      totalRows: 1,
    },
    200
  );
  assert.equal(wide.headers.length, 100);
  assert.equal(wide.rows[0].length, 100);
  assert.equal(wide.truncated, true);
  // An in-page truncation flag propagates even at small widths.
  assert.equal(shapeTable({ headers: [], rows: [["a"]], totalRows: 1, truncated: true }, 200).truncated, true);
});

test("renderCsv: RFC 4180 quoting for commas, quotes and newlines", () => {
  const csv = renderCsv({
    headers: ["Name", "Note"],
    rows: [
      ["Alice", 'He said "hi, there"'],
      ["Bob\nSmith", "plain"],
    ],
  });
  assert.equal(csv, 'Name,Note\r\nAlice,"He said ""hi, there"""\r\n"Bob\nSmith",plain');
  assert.equal(renderCsv({ headers: [], rows: [["one", "two"]] }), "one,two", "no header row, no header line");
  // Ragged rows are padded to a uniform width so the CSV is rectangular.
  assert.equal(renderCsv({ headers: ["Name", "Note"], rows: [["Bob"]] }), "Name,Note\r\nBob,", "ragged row padded");
  assert.equal(renderCsv({ headers: [], rows: [["a"], ["b", "c"]] }), "a,\r\nb,c", "widest row sets the width");
  // A leading formula character (after trimming) is neutralized.
  assert.equal(renderCsv({ headers: [], rows: [["=HYPERLINK(1)"]] }), "'=HYPERLINK(1)");
  assert.equal(renderCsv({ headers: [], rows: [["  =1+1"]] }), "'  =1+1");
  assert.equal(renderCsv({ headers: [], rows: [["@SUM(A1)"]] }), "'@SUM(A1)");
});

test("renderMarkdown: escapes pipes, builds the separator, synthesizes an empty header when there is none", () => {
  assert.equal(
    renderMarkdown({ headers: ["Name", "Note"], rows: [["a|b", "x"]] }),
    "| Name | Note |\n| --- | --- |\n| a\\|b | x |"
  );
  assert.equal(renderMarkdown({ headers: [], rows: [["one", "two"]] }), "|  |  |\n| --- | --- |\n| one | two |");
  assert.equal(renderMarkdown({ headers: [], rows: [] }), "");
});

// --- analysis: request-rule patterns ------------------------------------------

test("globToRegexPattern: Playwright glob semantics (* within a segment, ** across, {a,b} alternation)", () => {
  const matches = (glob: string, url: string) => new RegExp(globToRegexPattern(glob)).test(url);
  assert.equal(matches("**/*.png", "http://a.example/x/y.png"), true);
  assert.equal(matches("**/*.png", "http://a.example/x/y.jpg"), false);
  assert.equal(matches("http://a.example/*", "http://a.example/foo"), true);
  assert.equal(matches("http://a.example/*", "http://a.example/foo/bar"), false, "* does not cross /");
  assert.equal(matches("http://a.example/**", "http://a.example/foo/bar"), true);
  assert.equal(matches("**/*.{png,jpg}", "http://a.example/i.jpg"), true);
  assert.equal(matches("**/*.{png,jpg}", "http://a.example/i.gif"), false);
  assert.equal(matches("https://a.example/api\\*", "https://a.example/api*"), true, "backslash escapes");
  assert.throws(() => globToRegexPattern("**/{a,{b,c}}"), /nested/);
  assert.throws(() => globToRegexPattern("**/a}"), /unmatched/);
  assert.throws(() => globToRegexPattern("**/{a,b"), /unmatched/);
});

test("parseUrlPattern: /.../flags is a regex (g dropped), anything else a glob; bad regexes rejected", () => {
  const regex = parseUrlPattern("/\\/api\\/v\\d+\\//i");
  assert.equal(regex.kind, "regex");
  assert.ok(regex.match instanceof RegExp);
  assert.equal((regex.match as RegExp).test("http://x.example/API/V2/y"), true);
  assert.equal(parseUrlPattern("/abc/gi").match instanceof RegExp, true, "g is accepted and dropped");
  // y is dropped too: a retained sticky flag makes a reused RegExp
  // match only the first URL it ever sees (lastIndex carries over).
  const sticky = parseUrlPattern("/^https://a\\.example/api/y").match as RegExp;
  assert.equal(sticky.sticky, false);
  assert.equal(sticky.test("https://a.example/api/1"), true);
  assert.equal(sticky.test("https://a.example/api/2"), true, "second distinct URL still matches");
  assert.equal(parseUrlPattern("**/*.png").kind, "glob");
  assert.throws(() => parseUrlPattern("/[/"), /Invalid regex/);
  assert.throws(() => parseUrlPattern("/(/"), /Invalid regex/);
  assert.throws(() => parseUrlPattern("/abc"), /closing/);
  assert.throws(() => parseUrlPattern("/abc/z"), /unsupported flags/);
  assert.throws(() => parseUrlPattern("/(a+)+$/"), /catastrophic|nested/);
  assert.throws(() => parseUrlPattern(`/${"a".repeat(2001)}/`), /max 2000/);
  // Known bypass shapes of the textbook check: quantified alternation,
  // brace-quantified quantified groups, doubly-nested groups, and
  // quantified character-class runs all backtrack catastrophically.
  for (const evil of ["/(a|aa)+$/", "/((a)+)+$/", "/(a+){2,}$/", "/([a-z]+)+$/", "/(a|b)*$/"]) {
    assert.throws(() => parseUrlPattern(evil), /catastrophic/, evil);
  }
  // Plain quantified groups and unquantified alternations stay allowed.
  for (const ok of ["/(abc)+$/", "/(?:\\/api\\/items)+$/", "/(png|jpe?g)$/", "/\\/items\\/[0-9]+$/"]) {
    assert.equal(parseUrlPattern(ok).kind, "regex", ok);
  }
  // Glob star-run cap: repeated wildcards are rejected, ordinary ones pass.
  assert.throws(() => parseUrlPattern("**a**a**a**a**a"), /too many '\*' segments/);
  assert.equal(parseUrlPattern("**/*.png").kind, "glob");
  assert.equal(parseUrlPattern("https://a.example/**").kind, "glob");
});

test("validateRequestRule: mock defaults materialize; mismatched fields and forbidden headers rejected", () => {
  assert.deepEqual(
    validateRequestRule({ urlPattern: "**/api/item", action: "mock", body: "{}" }, { allowCookies: false }),
    {
      urlPattern: "**/api/item",
      action: "mock",
      status: 200,
      contentType: "text/plain; charset=utf-8",
      body: "{}",
    }
  );
  assert.deepEqual(
    validateRequestRule(
      { urlPattern: "**/x", action: "modify", headers: { "x-a": "1" }, removeHeaders: ["x-b"] },
      { allowCookies: false }
    ),
    { urlPattern: "**/x", action: "modify", headers: { "x-a": "1" }, removeHeaders: ["x-b"] }
  );
  // Fields that do not apply to the action are errors, not silently dropped.
  assert.throws(
    () => validateRequestRule({ urlPattern: "**/x", action: "block", body: "hi" }, { allowCookies: false }),
    /`body` applies only to mock rules, not "block"/
  );
  assert.throws(
    () =>
      validateRequestRule({ urlPattern: "**/x", action: "block", headers: { "x-a": "1" } }, { allowCookies: false }),
    /`headers` applies only to mock or modify rules, not "block"/
  );
  assert.throws(
    () => validateRequestRule({ urlPattern: "**/x", action: "block", removeHeaders: ["x-a"] }, { allowCookies: false }),
    /`removeHeaders` applies only to modify rules, not "block"/
  );
  assert.throws(
    () => validateRequestRule({ urlPattern: "**/x", action: "mock", removeHeaders: ["x-a"] }, { allowCookies: false }),
    /only to modify/
  );
  assert.throws(
    () => validateRequestRule({ urlPattern: "**/x", action: "modify", status: 201 }, { allowCookies: false }),
    /only to mock/
  );
  // Host is always off-limits; Cookie follows the cookie gate (any case).
  assert.throws(
    () =>
      validateRequestRule(
        { urlPattern: "**/x", action: "modify", headers: { Host: "evil.example" } },
        { allowCookies: true }
      ),
    /Host/
  );
  assert.throws(
    () =>
      validateRequestRule({ urlPattern: "**/x", action: "modify", removeHeaders: ["host"] }, { allowCookies: true }),
    /Host/
  );
  assert.throws(
    () =>
      validateRequestRule(
        { urlPattern: "**/x", action: "mock", headers: { cookie: "sid=1" } },
        { allowCookies: false }
      ),
    /Cookie/
  );
  assert.doesNotThrow(() =>
    validateRequestRule({ urlPattern: "**/x", action: "mock", headers: { cookie: "sid=1" } }, { allowCookies: true })
  );
  // Set-Cookie on a mock rule becomes a RESPONSE header: with the cookie
  // gate off it must not plant cookies for the mocked origin.
  assert.throws(
    () =>
      validateRequestRule(
        { urlPattern: "**/x", action: "mock", headers: { "Set-Cookie": "sid=planted; Domain=.victim.example" } },
        { allowCookies: false }
      ),
    /Set-Cookie.*ALLOW_COOKIES/
  );
  assert.doesNotThrow(() =>
    validateRequestRule(
      { urlPattern: "**/x", action: "mock", headers: { "set-cookie": "sid=own" } },
      { allowCookies: true }
    )
  );
  // An empty resourceTypes list would silently never apply; omit it instead.
  assert.throws(
    () => validateRequestRule({ urlPattern: "**/x", action: "block", resourceTypes: [] }, { allowCookies: false }),
    /resourceTypes.*empty|omit/
  );
  // A mock contentType with CR/LF (or empty) is rejected, like header values.
  assert.throws(
    () =>
      validateRequestRule(
        { urlPattern: "**/x", action: "mock", contentType: "text/html\r\nX-Probe: 1" },
        { allowCookies: false }
      ),
    /contentType/
  );
  assert.throws(
    () => validateRequestRule({ urlPattern: "**/x", action: "mock", contentType: "" }, { allowCookies: false }),
    /contentType/
  );
  // Header shape: token names, no CR/LF in values.
  assert.throws(
    () =>
      validateRequestRule(
        { urlPattern: "**/x", action: "modify", headers: { "bad name": "v" } },
        { allowCookies: false }
      ),
    /HTTP header name/
  );
  assert.throws(
    () =>
      validateRequestRule(
        { urlPattern: "**/x", action: "modify", headers: { "x-ok": "a\r\nb" } },
        { allowCookies: false }
      ),
    /CR or LF/
  );
  assert.throws(
    () => validateRequestRule({ urlPattern: "/[/", action: "block" }, { allowCookies: false }),
    /Invalid regex/
  );
  assert.equal(requestRuleApplies({ urlPattern: "**/x", action: "block" }, "image"), true);
  assert.equal(requestRuleApplies({ urlPattern: "**/x", action: "block", resourceTypes: ["image"] }, "fetch"), false);
  // Resource types are normalized to Playwright's lowercase spellings at
  // storage (aliases mapped, duplicates collapsed); unknown values are
  // rejected rather than silently never matching.
  assert.deepEqual(
    validateRequestRule(
      { urlPattern: "**/x", action: "block", resourceTypes: ["XMLHttpRequest", "Document", "xhr", " IMAGE "] },
      { allowCookies: false }
    ).resourceTypes,
    ["xhr", "document", "image"]
  );
  assert.throws(
    () =>
      validateRequestRule({ urlPattern: "**/x", action: "block", resourceTypes: ["imag"] }, { allowCookies: false }),
    /unknown resource type.*valid values/
  );
  // Spellings Chromium never reports (Playwright's Chromium mapping sends
  // Preflight to "other", subframe documents to "document" and beacons to
  // "ping") are rejected like unknown values, not stored to never match.
  for (const neverReported of ["beacon", "preflight", "iframe", "object"]) {
    assert.throws(
      () =>
        validateRequestRule(
          { urlPattern: "**/x", action: "block", resourceTypes: [neverReported] },
          { allowCookies: false }
        ),
      /unknown resource type/,
      neverReported
    );
  }
  assert.deepEqual(
    validateRequestRule(
      { urlPattern: "**/x", action: "block", resourceTypes: ["ping", "cspreport", "texttrack", "other"] },
      { allowCookies: false }
    ).resourceTypes,
    ["ping", "cspreport", "texttrack", "other"]
  );
  // A lone mock `content-type` HEADER becomes the stored contentType (and
  // leaves the headers); an explicit contentType wins over the header.
  const headerTyped = validateRequestRule(
    { urlPattern: "**/x", action: "mock", headers: { "Content-Type": "application/json", "x-a": "1" }, body: "{}" },
    { allowCookies: false }
  );
  assert.equal(headerTyped.contentType, "application/json");
  assert.deepEqual(headerTyped.headers, { "x-a": "1" });
  const explicitTyped = validateRequestRule(
    {
      urlPattern: "**/x",
      action: "mock",
      contentType: "text/html",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
    { allowCookies: false }
  );
  assert.equal(explicitTyped.contentType, "text/html");
  assert.deepEqual(explicitTyped.headers, {});
});

// --- analysis: HAR --------------------------------------------------------------

test("buildHar: HAR 1.2 shape, query/postData/redirect extraction, -1 timings, creator version", () => {
  const har = buildHar(
    [
      {
        method: "POST",
        url: "https://a.example/api?q=1&debug=true",
        requestHeaders: { "content-type": "application/json", cookie: "[REDACTED]" },
        postData: '{"a":1}',
        status: 302,
        statusText: "Found",
        responseHeaders: { location: "https://a.example/next", "content-type": "text/html" },
        mimeType: "text/html",
        sizeBytes: 10,
        startedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
        finishedAt: Date.UTC(2026, 0, 2, 3, 4, 5) + 40,
        bodyText: "<html>redirect</html>",
      },
      {
        method: "GET",
        url: "https://a.example/data",
        requestHeaders: {},
        status: 200,
        responseHeaders: { "content-type": "application/json" },
        mimeType: "application/json",
        sizeBytes: 5,
        timingMs: 12,
        startedAt: Date.UTC(2026, 0, 2, 3, 4, 6),
        bodyText: '{"ok":true}',
      },
    ],
    { version: "9.9.9", includeBodies: true, maxBytes: 100000 }
  );
  assert.equal(har.log.version, "1.2");
  assert.deepEqual(har.log.creator, { name: "mcp-browser", version: "9.9.9" });
  assert.equal(har.log.pages[0].id, "page_1");
  assert.ok(!("comment" in har.log), "nothing dropped, no comment");
  const [first, second] = har.log.entries;
  assert.equal(first.pageref, "page_1");
  assert.equal(first.startedDateTime, "2026-01-02T03:04:05.000Z");
  assert.equal(first.time, 40, "elapsed when timingMs is absent");
  assert.deepEqual(first.request.queryString, [
    { name: "q", value: "1" },
    { name: "debug", value: "true" },
  ]);
  assert.deepEqual(first.request.postData, { mimeType: "application/json", text: '{"a":1}' });
  assert.equal(first.request.headersSize, -1);
  assert.equal(first.response.redirectURL, "https://a.example/next");
  assert.equal(first.response.content.text, "<html>redirect</html>");
  assert.deepEqual(first.timings, { blocked: -1, dns: -1, connect: -1, send: -1, wait: -1, receive: -1 });
  assert.equal(second.time, 12);
  assert.equal(second.response.content.text, '{"ok":true}');
  assert.equal(second.response.bodySize, 5);
  assert.deepEqual(second.request.queryString, []);

  const noBodies = buildHar(
    [{ method: "GET", url: "https://a.example/", requestHeaders: {}, startedAt: 0, bodyText: "secret-body" }],
    { version: "1", includeBodies: false, maxBytes: 100000 }
  );
  assert.ok(!("text" in noBodies.log.entries[0].response.content), "bodies are embedded only on request");
});

test("buildHar: dropping oldest entries bounds size, records the drop in log.comment, stays valid JSON", () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({
    method: "GET",
    url: `https://a.example/${i}?pad=${"x".repeat(50)}`,
    requestHeaders: { "x-pad": "y".repeat(50) },
    status: 200,
    startedAt: i,
    bodyText: "b".repeat(150),
  }));
  const har = buildHar(entries, { version: "1", includeBodies: true, maxBytes: 2000 });
  const serialized = JSON.stringify(har, null, 2);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= 2000, `got ${Buffer.byteLength(serialized, "utf8")}`);
  assert.doesNotThrow(() => JSON.parse(serialized));
  assert.match(har.log.comment ?? "", /Dropped \d+ oldest/);
  assert.ok(har.log.entries.length < entries.length);
  assert.ok(har.log.entries.length >= 1, "dropping must not consume every entry");
  assert.ok(
    har.log.entries.at(-1)?.request.url.startsWith("https://a.example/19?"),
    `newest kept, got ${har.log.entries.at(-1)?.request.url}`
  );
});

test("buildHar: encoded vs decoded sizes, and an empty export still carries its one page", () => {
  const gzipped = buildHar(
    [
      {
        method: "GET",
        url: "https://a.example/gz",
        requestHeaders: {},
        startedAt: 0,
        sizeBytes: 1000,
        encodedSizeBytes: 1000,
        decodedSizeBytes: 10000,
        bodyText: "x".repeat(100),
      },
    ],
    { version: "1", includeBodies: true, maxBytes: 100000 }
  );
  assert.equal(gzipped.log.entries[0].response.content.size, 10000, "content.size is the decoded size");
  assert.equal(gzipped.log.entries[0].response.bodySize, 1000, "bodySize is the encoded wire size");
  const chunked = buildHar(
    [
      {
        method: "GET",
        url: "https://a.example/chunked",
        requestHeaders: {},
        startedAt: 0,
        sizeBytes: 10000,
        decodedSizeBytes: 10000,
      },
    ],
    { version: "1", includeBodies: true, maxBytes: 100000 }
  );
  assert.equal(chunked.log.entries[0].response.content.size, 10000);
  assert.equal(chunked.log.entries[0].response.bodySize, -1, "wire size unknown when only decoded was measured");

  // A capture-truncated body/URL is never exported as if complete: the
  // truncated postData (marker included) is omitted with bodySize 0, and
  // the truncated URL yields an empty queryString.
  const truncated = buildHar(
    [
      {
        method: "POST",
        url: "https://a.example/x?token=abc123[...TRUNCATED...]",
        urlTruncated: true,
        requestHeaders: { "content-type": "text/plain" },
        postData: "abc[...TRUNCATED: showing 3 of 9000 bytes...]",
        postBodyTruncated: true,
        startedAt: 0,
      },
    ],
    { version: "1", includeBodies: false, maxBytes: 100000 }
  );
  const truncatedEntry = truncated.log.entries[0];
  assert.equal(truncatedEntry.request.postData, undefined, "truncated postData must be omitted");
  assert.equal(truncatedEntry.request.bodySize, 0);
  assert.deepEqual(truncatedEntry.request.queryString, [], "a truncated URL has no reliable queryString");

  // A tiny cap shrinks the page title instead of returning over-cap JSON.
  const tiny = buildHar([], { version: "1", includeBodies: false, maxBytes: 1024, pageTitle: "T".repeat(1024) });
  assert.ok(Buffer.byteLength(JSON.stringify(tiny, null, 2), "utf8") <= 1024);
  assert.ok(tiny.log.pages[0].title.length < 1024);
  const empty = buildHar([], { version: "1", includeBodies: false, maxBytes: 100000 });
  assert.deepEqual(empty.log.entries, []);
  assert.equal(empty.log.pages.length, 1, "an empty export still emits its single page object");
  assert.equal(empty.log.pages[0].id, "page_1");
});

// --- analysis: network conditions ----------------------------------------------

test("network presets and resolution: preset replaces network fields, none clears, mixing is rejected", () => {
  assert.deepEqual(NETWORK_PRESETS["slow-3g"], { offline: false, latencyMs: 400, downloadKbps: 400, uploadKbps: 160 });
  assert.equal(NETWORK_PRESETS.offline.offline, true);
  const current = { offline: true, latencyMs: 5, downloadKbps: 10, uploadKbps: 20, cpuSlowdown: 4 };
  assert.deepEqual(resolveNetworkConditions(current, { preset: "none" }), {
    offline: false,
    latencyMs: 0,
    downloadKbps: null,
    uploadKbps: null,
    cpuSlowdown: null,
  });
  assert.deepEqual(
    resolveNetworkConditions(current, { preset: "none", cpuSlowdown: 4 }),
    { offline: false, latencyMs: 0, downloadKbps: null, uploadKbps: null, cpuSlowdown: 4 },
    "an explicit cpuSlowdown applies on top of the cleared none preset"
  );
  assert.deepEqual(resolveNetworkConditions(current, { preset: "4g" }), {
    offline: false,
    latencyMs: 20,
    downloadKbps: 4000,
    uploadKbps: 3000,
    cpuSlowdown: 4, // a preset is a network preset; CPU carries over
  });
  assert.deepEqual(resolveNetworkConditions(current, { preset: "offline", cpuSlowdown: 2 }), {
    offline: true,
    latencyMs: 0,
    downloadKbps: null,
    uploadKbps: null,
    cpuSlowdown: 2,
  });
  assert.deepEqual(resolveNetworkConditions(current, { latencyMs: 500 }), { ...current, latencyMs: 500 });
  assert.throws(() => resolveNetworkConditions(current, { preset: "4g", offline: true }), /cannot be combined/);
  assert.throws(() => resolveNetworkConditions(current, { preset: "none", downloadKbps: 5 }), /cannot be combined/);
  assert.equal(hasNetworkPatch({}), false);
  assert.equal(hasNetworkPatch({ preset: "none" }), true);
  assert.equal(hasNetworkPatch({ cpuSlowdown: 3 }), true);
});

test("toCdpNetworkConditions: kbps become bytes/sec, null is -1 (unlimited), CPU defaults to 1", () => {
  assert.deepEqual(
    toCdpNetworkConditions({ offline: false, latencyMs: 100, downloadKbps: 400, uploadKbps: null, cpuSlowdown: null }),
    { offline: false, latency: 100, downloadThroughput: 50000, uploadThroughput: -1, cpuThrottlingRate: 1 }
  );
  assert.equal(
    toCdpNetworkConditions({ offline: true, latencyMs: 0, downloadKbps: 1, uploadKbps: 1, cpuSlowdown: 20 })
      .cpuThrottlingRate,
    20
  );
});

// --- analysis: storage shaping and state validation -----------------------------

test("shapeStorageEntries: value/key caps, selected key, byte bound drops trailing keys", () => {
  const entries = { a: "1", b: "x".repeat(9000), c: "3" };
  const shaped = shapeStorageEntries(entries, {});
  assert.equal(shaped.total, 3);
  assert.equal(shaped.truncated, false);
  assert.equal(shaped.entries.a, "1");
  assert.equal(Array.from(shaped.entries.b).length, 4096);
  assert.deepEqual(shapeStorageEntries(entries, { key: "c" }), { entries: { c: "3" }, total: 1, truncated: false });
  assert.deepEqual(shapeStorageEntries(entries, { key: "missing" }), { entries: {}, total: 0, truncated: false });
  // The store's real total can exceed what was read back (page-side cap).
  const capped = shapeStorageEntries({ a: "1" }, { total: 5000 });
  assert.equal(capped.total, 5000);
  assert.equal(capped.truncated, true);
  const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, "v".repeat(100)]));
  const bounded = shapeStorageEntries(many, { maxBytes: 500 });
  assert.ok(Object.keys(bounded.entries).length < 200, "byte bound bites before the key cap");
  assert.equal(bounded.total, 250);
  assert.equal(bounded.truncated, true);
  const keyCapped = shapeStorageEntries(many, {});
  assert.equal(Object.keys(keyCapped.entries).length, 200);
  assert.equal(keyCapped.truncated, true);
  // Oversize keys are dropped (never truncated into a different key),
  // and the byte bound keeps a fitting prefix without re-measuring.
  const bigKey = "k".repeat(10000);
  const withBigKey = shapeStorageEntries({ [bigKey]: "v", ok: "1" }, { maxBytes: 100000 });
  assert.deepEqual(Object.keys(withBigKey.entries), ["ok"]);
  assert.equal(withBigKey.truncated, true, "the dropped oversize key counts as truncated");
});

test("shapeStorageEntries: the bound covers the pretty-printed wrapper form, not just compact JSON", () => {
  // 200 emoji-heavy entries: compact accounting used to pass them all under
  // a 1MiB cap while the pretty-printed tool result overflowed it and was
  // cut mid-string by the outer backstop instead of cleanly truncated.
  const entries: Record<string, string> = {};
  for (let i = 0; i < 200; i++) entries[`k${i}`] = "😀".repeat(1400);
  const maxBytes = 1048576;
  const shaped = shapeStorageEntries(entries, { maxBytes });
  const wrapper = JSON.stringify(
    {
      origin: "https://example.com",
      kind: "local",
      total: shaped.total,
      truncated: shaped.truncated,
      entries: shaped.entries,
    },
    null,
    2
  );
  assert.ok(
    Buffer.byteLength(wrapper, "utf8") <= maxBytes,
    `pretty wrapper is ${Buffer.byteLength(wrapper, "utf8")} bytes over ${maxBytes}`
  );
  assert.equal(shaped.truncated, true);
});

test("validateStorageState: the ~4KiB cookie cap is measured in UTF-8 bytes, not UTF-16 units", () => {
  const emojiValue = "😀".repeat(1500); // ~3000 UTF-16 units, ~6000 UTF-8 bytes
  assert.throws(
    () =>
      validateStorageState({
        cookies: [{ name: "sid", value: emojiValue, domain: "example.com", path: "/" }],
        origins: [],
      }),
    /4KiB|exceeds/
  );
  // The same cookie in ASCII just under the byte cap still validates.
  const ok = validateStorageState({
    cookies: [{ name: "sid", value: "x".repeat(4000), domain: "example.com", path: "/" }],
    origins: [],
  });
  assert.equal(ok.cookies.length, 1);
});

test("storageOriginForUrl: http(s) origins pass, opaque origins rejected with a clear error", () => {
  assert.equal(storageOriginForUrl("http://127.0.0.1:5173/page?x=1"), "http://127.0.0.1:5173");
  assert.equal(storageOriginForUrl("https://example.com/"), "https://example.com");
  assert.throws(() => storageOriginForUrl("about:blank"), /opaque origin/);
  assert.throws(() => storageOriginForUrl("data:text/html,hi"), /opaque origin/);
  assert.throws(() => storageOriginForUrl("file:///tmp/x.html"), /opaque origin/);
});

test("validateStorageState / parseStorageStateJson: normalization, and every shape error before any restore", () => {
  const parsed = parseStorageStateJson(
    JSON.stringify({
      cookies: [{ name: "sid", value: "1", domain: "127.0.0.1" }],
      origins: [{ origin: "http://127.0.0.1:5173/", localStorage: [{ name: "tok", value: "abc" }] }],
      futureField: true,
    })
  );
  assert.deepEqual(parsed.cookies, [
    {
      name: "sid",
      value: "1",
      domain: "127.0.0.1",
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  assert.deepEqual(parsed.origins, [
    { origin: "http://127.0.0.1:5173", localStorage: [{ name: "tok", value: "abc" }] },
  ]);
  assert.deepEqual(validateStorageState({}), { cookies: [], origins: [] });
  assert.throws(() => parseStorageStateJson("{nope"), /not valid JSON/);
  assert.throws(() => validateStorageState([]), /storage-state object/);
  assert.throws(() => validateStorageState({ cookies: 5 }), /storage-state object/);
  assert.throws(() => validateStorageState({ cookies: [{ name: "x" }] }), /cookies\[0\]/);
  assert.throws(
    () => validateStorageState({ cookies: [{ name: "x", value: "y", domain: "d", sameSite: "Bogus" }] }),
    /sameSite/
  );
  assert.throws(
    () => validateStorageState({ origins: [{ origin: "file:///etc", localStorage: [] }] }),
    /origins\[0\].*not an http/
  );
  assert.throws(
    () => validateStorageState({ origins: [{ origin: "https://a.example", localStorage: [{ name: 1, value: "v" }] }] }),
    /localStorage\[0\]/
  );
  // Explicit null is present-but-not-an-array: reject, never treat as
  // missing (which would let a restore clear the session untouched).
  assert.throws(() => validateStorageState({ cookies: null, origins: null }), /storage-state object/);
  assert.throws(() => validateStorageState({ cookies: null }), /storage-state object/);
  assert.throws(
    () => validateStorageState({ origins: [{ origin: "https://a.example", localStorage: null }] }),
    /localStorage must be an array/
  );
  // expires outside Playwright's accepted range (-1 or 0..253402300799)
  // is rejected HERE, before anything is cleared by the restore.
  for (const badExpires of [-2, -100, 253402300800, 1e20]) {
    assert.throws(
      () => validateStorageState({ cookies: [{ name: "x", value: "y", domain: "d", expires: badExpires }] }),
      /expires/,
      `expires=${badExpires}`
    );
  }
  assert.equal(
    validateStorageState({ cookies: [{ name: "x", value: "y", domain: "d", expires: 253402300799 }] }).cookies[0]
      .expires,
    253402300799
  );
  // Platform-invalid cookie syntax/lengths fail HERE, before the restore
  // clears anything: separators in names, malformed domains, relative
  // paths, SameSite=None without Secure, and oversized cookies/entries.
  const badCookie = (cookie: Record<string, unknown>) => () => validateStorageState({ cookies: [cookie] });
  assert.throws(badCookie({ name: "a;b", value: "y", domain: "d.example" }), /cookies\[0\]\.name/);
  assert.throws(badCookie({ name: "a=b", value: "y", domain: "d.example" }), /cookies\[0\]\.name/);
  assert.throws(badCookie({ name: "x", value: "y", domain: "bad domain.example" }), /domain/);
  assert.throws(badCookie({ name: "x", value: "y", domain: "d.example", path: "relative" }), /path must start/);
  assert.throws(
    badCookie({ name: "x", value: "y", domain: "d.example", sameSite: "None", secure: false }),
    /sameSite "None" requires/
  );
  assert.throws(badCookie({ name: "x", value: "y".repeat(5000), domain: "d.example" }), /4KiB/);
  // No per-entry localStorage cap: Chromium imposes none, so a state
  // save_state itself produced (a >1MiB value, a >1024-char key) must
  // round-trip through load_state validation untouched.
  const bigState = validateStorageState({
    origins: [
      {
        origin: "https://a.example",
        localStorage: [{ name: "k".repeat(2000), value: "v".repeat(1024 * 1024 + 1) }],
      },
    ],
  });
  assert.equal(bigState.origins[0]?.localStorage[0]?.name.length, 2000);
  assert.equal(bigState.origins[0]?.localStorage[0]?.value.length, 1024 * 1024 + 1);
  assert.doesNotThrow(() =>
    validateStorageState({
      cookies: [{ name: "x", value: "y", domain: ".d.example", path: "/", sameSite: "None", secure: true }],
    })
  );
  // An IPv6-literal cookie domain (a site served from an IPv6 literal) is
  // valid state: colons/brackets must not fail the hostname label grammar.
  for (const domain of ["2606:4700:4700::1111", "[2606:4700:4700::1111]", "::1", "[::1]"]) {
    assert.doesNotThrow(badCookie({ name: "x", value: "y", domain }), `IPv6 domain ${domain}`);
  }
  assert.throws(badCookie({ name: "x", value: "y", domain: "not:an:ip" }), /domain/);
  // Two origins normalizing to the same origin merge (later same-name wins).
  const merged = validateStorageState({
    origins: [
      {
        origin: "https://a.example/",
        localStorage: [
          { name: "x", value: "1" },
          { name: "y", value: "old" },
        ],
      },
      {
        origin: "https://a.example:443",
        localStorage: [
          { name: "y", value: "new" },
          { name: "z", value: "3" },
        ],
      },
    ],
  });
  assert.deepEqual(merged.origins, [
    {
      origin: "https://a.example",
      localStorage: [
        { name: "x", value: "1" },
        { name: "y", value: "new" },
        { name: "z", value: "3" },
      ],
    },
  ]);
});

// --- prompts ---------------------------------------------------------------------

function promptText(result: ReturnType<typeof buildAnalyzeSiteTrafficPrompt>): string {
  const message = result.messages[0];
  assert.equal(message.role, "user");
  assert.equal(message.content.type, "text");
  return message.content.text;
}

test("prompt builders: exact tools in order, untrusted-content warning, gated tools only when registered", () => {
  const off = { allowEvaluate: false };
  const analyzeOff = promptText(buildAnalyzeSiteTrafficPrompt({ url: "https://a.example/" }, off));
  assert.match(analyzeOff, /untrusted/);
  assert.match(analyzeOff, /analyze_traffic/);
  assert.match(analyzeOff, /get_traffic/);
  assert.match(analyzeOff, /get_response_body/);
  assert.match(analyzeOff, /discover_api/);
  assert.match(analyzeOff, /export_har/);
  assert.ok(!analyzeOff.includes("evaluate"), `evaluate-off prompt leaked the tool name:\n${analyzeOff}`);
  const analyzeOn = promptText(
    buildAnalyzeSiteTrafficPrompt({ url: "https://a.example/" }, { ...off, allowEvaluate: true })
  );
  assert.match(analyzeOn, /`evaluate`/);

  const fill = promptText(buildFillAndSubmitFormPrompt({ url: "https://a.example/form", goal: "Sign up as Ada" }, off));
  assert.match(fill, /fill_form/);
  assert.match(fill, /Sign up as Ada/);
  assert.ok(!fill.includes("evaluate"));
  const fillOn = promptText(
    buildFillAndSubmitFormPrompt({ url: "https://a.example/", goal: "g" }, { ...off, allowEvaluate: true })
  );
  assert.match(fillOn, /`evaluate`/);
  // Steps run in order, so the evaluate clarification must precede the
  // final report step it exists to inform.
  assert.ok(fillOn.indexOf("`evaluate`") < fillOn.indexOf("report what the page shows"), fillOn);

  assert.match(promptText(buildExtractPageContentPrompt({ url: "https://a.example/" }, off)), /extract_markdown/);
  assert.match(
    promptText(buildExtractPageContentPrompt({ url: "https://a.example/", format: "text" }, off)),
    /extract_text/
  );
  assert.match(
    promptText(buildExtractPageContentPrompt({ url: "https://a.example/", format: "html" }, off)),
    /get_html/
  );
  assert.match(promptText(buildExtractPageContentPrompt({ url: "https://a.example/" }, off)), /extract_metadata/);

  const debug = promptText(buildDebugPageErrorsPrompt({ url: "https://a.example/" }, off));
  assert.match(debug, /console_log/);
  assert.match(debug, /failedOnly/);
  assert.match(debug, /screenshot/);
  // The buffers survive navigation: the workflow must bookmark the
  // console and clear traffic BEFORE navigating, then read since the
  // baseline — in that order.
  const clearAt = debug.indexOf("clear_traffic");
  const navigateAt = debug.indexOf("navigate");
  const sinceAt = debug.indexOf("since");
  assert.ok(clearAt > -1 && navigateAt > clearAt && sinceAt > navigateAt, debug);

  const audit = promptText(buildAuditSitePrompt({ url: "https://a.example/" }, off));
  for (const tool of ["analyze_traffic", "audit_page", "performance_metrics", "discover_api"]) {
    assert.ok(audit.includes(`\`${tool}\``), `audit prompt should name ${tool}:\n${audit}`);
  }
  assert.match(audit, /prioritized/);
  assert.ok(!audit.includes("evaluate"), `audit prompt leaked the gated tool name:\n${audit}`);
  for (const text of [analyzeOff, fill, debug, audit]) assert.match(text, /untrusted/);
});

test("doc counts: README and architecture state the registry's tool, prompt and resource counts", async () => {
  const root = join(__dirname, "..");
  const read = (rel: string): string => readFileSync(join(root, rel), "utf8");
  // The generated reference is dumped from the live registry (CI keeps it
  // fresh), so its total is the registry's own count.
  const generated = read("docs/tools.generated.md");
  const totalMatch = /Total: (\d+) tools\./.exec(generated);
  assert.ok(totalMatch, "generated docs carry the registry tool total");
  const registryTotal = Number((totalMatch as RegExpExecArray)[1]);

  // Derive all three gate tiers from the LIVE registry: one child process
  // per env quadrant (config is a frozen singleton, so the quadrants
  // cannot be built in this process), each listing its registered tools
  // over an in-memory MCP transport. A consistently-wrong tier in the
  // docs (e.g. 54/61/66) now fails here, as does a profiles-only tool
  // addition the other harnesses' exact counts cannot see.
  const listToolsInChild = (env: Record<string, string>): string[] => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, LOG_LEVEL: "silent", ...env };
    for (const key of ["ALLOW_COOKIES", "ALLOW_EVALUATE", "PROFILE_DIR"]) {
      if (!(key in env)) delete childEnv[key];
    }
    const script = `
      const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = require(${JSON.stringify(join(root, "node_modules/@modelcontextprotocol/sdk/dist/cjs/inMemory.js"))});
      const { buildServer } = require(${JSON.stringify(join(__dirname, "tools.js"))});
      (async () => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "doc-counts", version: "0" });
        await Promise.all([client.connect(clientTransport), buildServer("doc-counts").connect(serverTransport)]);
        const tools = await client.listTools();
        process.stdout.write(JSON.stringify(tools.tools.map((t) => t.name)));
        await client.close();
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    const out = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      env: childEnv,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(out.status, 0, `tool-list child failed: ${out.stderr}`);
    return JSON.parse(out.stdout) as string[];
  };
  const liveTiers = [
    listToolsInChild({}).length,
    listToolsInChild({ ALLOW_COOKIES: "true", ALLOW_EVALUATE: "true" }).length,
    listToolsInChild({ ALLOW_COOKIES: "true", ALLOW_EVALUATE: "true", PROFILE_DIR: "/tmp/mcp-browser-doc-counts" })
      .length,
  ];

  const readme = read("README.md");
  const arch = read("docs/architecture.md");
  const readmeCounts =
    /(\d+) tools by default, (\d+) when both gates below are on, and (\d+)\s+when persisted profiles are also enabled/.exec(
      readme
    );
  assert.ok(readmeCounts, "README states the three tool counts");
  const archCounts =
    /(\d+) by default, (\d+) with both the[\s\S]*?gates on, (\d+) when persisted profiles are also enabled/.exec(arch);
  assert.ok(archCounts, "architecture states the three tool counts");
  const counts = (m: RegExpExecArray): number[] => [Number(m[1]), Number(m[2]), Number(m[3])];
  assert.deepEqual(counts(archCounts as RegExpExecArray), counts(readmeCounts as RegExpExecArray));
  assert.deepEqual(counts(readmeCounts as RegExpExecArray), liveTiers, "README tiers match the live registry tiers");
  const [byDefault, bothGates, all] = counts(readmeCounts as RegExpExecArray);
  assert.ok(byDefault < bothGates && bothGates < all, "gate tiers are ordered");
  assert.equal(all, registryTotal, "the full-surface count matches the registry total");

  const promptCount = [...read("src/prompts.ts").matchAll(/server\.registerPrompt\(/g)].length;
  assert.equal(promptCount, 6);
  assert.match(readme, /six MCP prompts/);
  assert.match(arch, /six MCP prompts/);

  const templateCount = [...read("src/tools.ts").matchAll(/suffix: "/g)].length;
  assert.equal(templateCount, 3);
  assert.match(arch, /three templates/);
  assert.match(arch, /a static\s+`browser:\/\/tabs` resource/);
});

test("stringifyEvaluateResult: BigInt, circular, RegExp and Error results serialize instead of throwing", () => {
  assert.deepEqual(JSON.parse(stringifyEvaluateResult(10n)), { result: "10" });
  const cyclic: Record<string, unknown> = { name: "root" };
  cyclic.self = cyclic;
  cyclic.child = { parent: cyclic };
  const cyclicOut = JSON.parse(stringifyEvaluateResult(cyclic)) as { result: { self: string } };
  assert.equal(cyclicOut.result.self, "[Circular]");
  assert.deepEqual(JSON.parse(stringifyEvaluateResult(/ab+c/gi)), { result: "/ab+c/gi" });
  assert.equal((JSON.parse(stringifyEvaluateResult(new Error("boom"))) as { result: string }).result, "Error: boom");
  assert.deepEqual(JSON.parse(stringifyEvaluateResult(undefined)), { result: null });
  // A nested BigInt deep in an ordinary result survives too.
  assert.deepEqual(JSON.parse(stringifyEvaluateResult({ n: 7n, list: [1n] })), { result: { n: "7", list: ["1"] } });
  // A repeated (shared but acyclic) reference is NOT circular: Playwright
  // preserves identity for repeated refs, so both positions serialize fully.
  const shared = { x: 1 };
  assert.deepEqual(JSON.parse(stringifyEvaluateResult({ a: shared, b: shared, list: [shared] })), {
    result: { a: { x: 1 }, b: { x: 1 }, list: [{ x: 1 }] },
  });
});

test("cleanErrorMessage: keeps what failed, drops terminal codes and the call log", () => {
  const raw =
    "locator.click: Timeout 300ms exceeded.\nCall log:\n\u001b[2m  - waiting for locator('#x').first()\u001b[22m\n";
  assert.equal(cleanErrorMessage(raw), "locator.click: Timeout 300ms exceeded.");
  assert.equal(cleanErrorMessage("Unknown tabId: abc"), "Unknown tabId: abc");
  assert.equal(cleanErrorMessage("\u001b[31mred\u001b[39m alert"), "red alert");
  // Multi-line errors without a Call log still reduce to the first line.
  assert.equal(
    cleanErrorMessage("page.evaluate: Error: boom\n  at script.js:1:1\nsecond line"),
    "page.evaluate: Error: boom"
  );
  assert.equal(cleanErrorMessage("\n\n  actual failure  \nmore"), "actual failure");
});
