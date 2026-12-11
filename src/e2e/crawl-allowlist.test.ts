// The crawl under URL_ALLOWLIST, in its own process (config is a frozen
// singleton, so this harness's env cannot coexist with crawl.test.ts's).
// The fixture root at site.example.test links same-site to
// other.example.test — a host the allowlist blocks. Chromium maps both
// names to the fixture server (--host-resolver-rules), so the fixture's
// own hit counter proves the blocked host was never fetched — for a
// direct link, for a redirect hop during crawl navigation, for a
// robots.txt that redirects to the blocked host, and for a start URL
// that redirects cross-site before any frontier rebasing.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect } from "./mcp-client";

interface CrawlPage {
  url: string;
  finalUrl: string;
  depth: number;
  status: number | null;
  error?: string;
}

interface CrawlResult {
  pages: CrawlPage[];
  crawled: number;
  stoppedBy: string;
  robots: { fetched: number; rulesApplied: boolean };
}

test("mcp-browser e2e: crawl respects URL_ALLOWLIST (blocked host never fetched)", async (t) => {
  const harness = await startHarness({
    env: { URL_ALLOWLIST: "site.example.test" },
    chromiumArgs: ["--host-resolver-rules=MAP site.example.test 127.0.0.1,MAP other.example.test 127.0.0.1"],
  });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  const port = new URL(harness.fixtureUrl).port;
  const assertBlockedNeverFetched = () =>
    assert.equal(
      harness.fixtureRequestCount("/crawl-blocked-target"),
      0,
      "the blocked host was never fetched (fixture hit count)"
    );

  await t.test("a direct link to the blocked host is recorded as an error and never fetched", async () => {
    const result = await driver.callJson<CrawlResult>("crawl", {
      url: `http://site.example.test:${port}/crawl-allowlist`,
      sameOrigin: false,
      delayMs: 0,
    });

    const blocked = result.pages.find((p) => p.url.includes("other.example.test"));
    assert.ok(blocked, `the blocked-host page should be recorded: ${JSON.stringify(result.pages)}`);
    assert.equal(blocked.status, null);
    assert.match(blocked.error ?? "", /URL_ALLOWLIST/);
    assert.equal(
      blocked.finalUrl,
      blocked.url,
      "a visit refused before navigation reports the attempted URL, not the previous page's"
    );
    assertBlockedNeverFetched();

    const root = result.pages.find((p) => p.url.includes("site.example.test"));
    assert.equal(root?.status, 200, "the allowlisted origin crawls normally");
  });

  await t.test("an allowlisted page redirecting to the blocked host fails the visit without fetching it", async () => {
    const result = await driver.callJson<CrawlResult>("crawl", {
      url: `http://site.example.test:${port}/crawl-allowlist-redirect`,
      sameOrigin: false,
      delayMs: 0,
    });
    const redirecting = result.pages.find((p) => p.url.includes("/crawl-redirects-to-blocked"));
    assert.ok(redirecting, `the redirecting page should be recorded: ${JSON.stringify(result.pages)}`);
    assert.match(redirecting.error ?? "", /URL_ALLOWLIST|blocked/i, redirecting.error);
    assertBlockedNeverFetched();
  });

  await t.test(
    "robots.txt redirecting to the blocked host means allowed, and the target is never fetched",
    async () => {
      // The fixture's /robots.txt on site.example.test 302s to the blocked
      // host: the guarded load fails, crawling proceeds on the allowlisted
      // origin, and the redirect target is never reached.
      const result = await driver.callJson<CrawlResult>("crawl", {
        url: `http://site.example.test:${port}/crawl-allowlist`,
        sameOrigin: true,
        delayMs: 0,
      });
      const root = result.pages.find((p) => p.url.includes("/crawl-allowlist"));
      assert.equal(root?.status, 200, "crawl proceeds despite the failed robots load");
      assert.equal(result.robots.fetched, 0, "the redirected robots load never completed");
      assertBlockedNeverFetched();
    }
  );

  await t.test("a start URL redirecting cross-site to the blocked host fails without fetching it", async () => {
    const result = await driver.callJson<CrawlResult>("crawl", {
      url: `http://site.example.test:${port}/redirect?to=${encodeURIComponent(
        `http://other.example.test:${port}/crawl-blocked-target`
      )}`,
      sameOrigin: false,
      delayMs: 0,
    });
    assert.equal(result.pages.length, 1, `only the failed start page is recorded: ${JSON.stringify(result.pages)}`);
    assert.match(result.pages[0].error ?? "", /URL_ALLOWLIST|blocked/i, result.pages[0].error);
    assertBlockedNeverFetched();
  });
});
