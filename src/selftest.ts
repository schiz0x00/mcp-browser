// Minimal runnable self-check — node:test + node:assert, no framework, no
// new deps. Set env *before* importing config/browser/server: config.ts
// validates eagerly at import time and TS preserves source order for
// commonjs emit, so this runs ahead of the require() calls below.
process.env.API_KEY = "selftest-dummy-key-do-not-use-in-prod-0000";
process.env.RATE_LIMIT_MAX = "3";
process.env.RATE_LIMIT_WINDOW_MS = "150";
process.env.RATE_LIMIT_MAX_IPS = "5";
// URL_ALLOWLIST intentionally left unset: config is a frozen singleton
// parsed once at import, so the scheme/IP checks below are exercised on
// their own; the allowlist suffix-match is a pure function tested in
// isolation (it doesn't read config directly, see hostAllowedBySuffix).

import test from "node:test";
import assert from "node:assert/strict";
import { assertUrlAllowed, checkUrlAllowed, hostAllowedBySuffix, looksTextLike, truncateText, pushBounded } from "./browser";
import { parseBool } from "./config";
import { rateLimited, rateBucketCount } from "./server";

// --- assertUrlAllowed (finding 5: SSRF guard) -------------------------------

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

// --- checkUrlAllowed (finding: SSRF guard bypassable via redirect) ---------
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

// --- traffic ring buffer bound (finding 3) ----------------------------------

test("pushBounded: caps the buffer and drops the oldest entry first", () => {
  const buf: number[] = [];
  for (let i = 0; i < 10; i++) pushBounded(buf, i, 5);
  assert.equal(buf.length, 5);
  assert.deepEqual(buf, [5, 6, 7, 8, 9]); // 0..4 evicted, oldest-first
});

// --- truncation helpers (finding 3, 7, 17) ----------------------------------

test("truncateText: passes short text through unchanged", () => {
  assert.equal(truncateText("hello", 100), "hello");
});

test("truncateText: caps long text at the byte budget and marks it truncated", () => {
  const big = "x".repeat(1000);
  const out = truncateText(big, 100);
  assert.ok(Buffer.byteLength(out, "utf8") > 100); // marker pushes it over 100
  assert.ok(out.startsWith("x".repeat(100)));
  assert.match(out, /TRUNCATED/);
  assert.match(out, /showing 100 of 1000 bytes/);
});

test("truncateText: never splits a multi-byte UTF-8 character", () => {
  // 99 ascii bytes + "é" (0xC3 0xA9) = 101 bytes total; a 100-byte cap lands
  // exactly between the two bytes of "é".
  const text = "a".repeat(99) + "é";
  const out = truncateText(text, 100);
  const head = out.split("\n[...TRUNCATED")[0];
  assert.equal(head, "a".repeat(99));
  assert.ok(!head.includes("�"), "must not contain a UTF-8 replacement character");
  assert.equal(Buffer.byteLength(head, "utf8"), 99);
  assert.match(out, /showing 99 of 101 bytes/);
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

// --- rate limiter sliding window (finding 13) -------------------------------

test("rateLimited: allows up to RATE_LIMIT_MAX, blocks the next, then resets after the window", async () => {
  const ip = "203.0.113.7-selftest";
  assert.equal(rateLimited(ip), false); // 1
  assert.equal(rateLimited(ip), false); // 2
  assert.equal(rateLimited(ip), false); // 3 (RATE_LIMIT_MAX=3)
  assert.equal(rateLimited(ip), true); // 4th in-window call is blocked

  await new Promise((resolve) => setTimeout(resolve, 200)); // > RATE_LIMIT_WINDOW_MS=150

  assert.equal(rateLimited(ip), false); // window has slid past the old hits
});

test("rateLimited: bucket map never exceeds RATE_LIMIT_MAX_IPS", () => {
  // RATE_LIMIT_MAX_IPS=5 (see header env override). Absolute bound, not a
  // delta off the pre-test count — robust to whatever other tests already
  // inserted, and to node:test's execution order.
  for (let i = 0; i < 20; i++) rateLimited(`cap-evict-ip-${i}`);
  assert.ok(rateBucketCount() <= 5, `expected size <= 5, got ${rateBucketCount()}`);
});
