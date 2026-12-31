// End-to-end coverage of the `crawl` tool against the fixture site in
// harness.ts: BFS order/depth, robots and offsite skips, a cycle, a 404,
// a non-HTML page, maxPages/maxDepth stops, include/exclude filtering,
// the caller's active tab and refs untouched, MAX_TABS, progress
// notifications, and the crawl-site prompt.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect, eventually, type Driver, type ProgressInfo } from "./mcp-client";

interface CrawlPage {
  url: string;
  finalUrl: string;
  depth: number;
  status: number | null;
  title: string;
  contentType: string | null;
  links: number;
  content?: string;
  metadata?: { title: string };
  error?: string;
}

interface CrawlResult {
  startUrl: string;
  pages: CrawlPage[];
  crawled: number;
  skipped: { robots: number; filtered: number; duplicate: number; offsite: number; nonHtml: number; limit: number };
  stoppedBy: string;
  robots: { fetched: number; rulesApplied: boolean };
  durationMs: number;
}

interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line as string);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return (m as RegExpExecArray)[1];
}

test("mcp-browser e2e: crawl", async (t) => {
  const harness = await startHarness({ env: { MAX_TABS: "2" } });
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;
  const crawl = (args: Record<string, unknown>) => driver.callJson<CrawlResult>("crawl", { delayMs: 0, ...args });

  await t.test("breadth-first crawl: order, depth, robots/offsite/duplicate/non-HTML skips, 404 recorded", async () => {
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    const beforeTabs = await driver.callJson<TabInfo[]>("list_tabs");

    const result = await crawl({ url: url("crawl") });
    assert.equal(result.startUrl, url("crawl"));
    assert.equal(result.stoppedBy, "done");
    assert.equal(result.crawled, 6);
    assert.equal(result.crawled, result.pages.length);
    assert.deepEqual(
      result.pages.map((p) => new URL(p.url).pathname),
      ["/crawl", "/crawl/a", "/crawl/b", "/crawl/missing", "/crawl/data.txt", "/crawl/c"],
      "breadth-first visit order"
    );
    assert.deepEqual(
      result.pages.map((p) => p.depth),
      [0, 1, 1, 1, 1, 2]
    );
    const [root, a, , missing, data] = result.pages as [CrawlPage, CrawlPage, CrawlPage, CrawlPage, CrawlPage];
    assert.equal(root.title, "crawl root");
    assert.equal(root.links, 6, "a, b, private, missing, data and the offsite link");
    assert.equal(root.metadata?.title, "crawl root", "default extract is metadata");
    assert.ok(!("content" in root));
    assert.equal(a.links, 3);
    assert.equal(missing.status, 404, "the broken link is recorded with its status");
    assert.equal(data.status, 200);
    assert.match(data.contentType ?? "", /text\/plain/);
    assert.equal(data.links, 0, "non-HTML responses are recorded but not parsed");
    assert.ok(!("metadata" in data));

    assert.equal(result.skipped.robots, 1, "the disallowed page was skipped by robots.txt");
    assert.equal(result.skipped.offsite, 1, "the other-port link was skipped as offsite");
    assert.equal(result.skipped.nonHtml, 1);
    assert.equal(result.skipped.filtered, 0);
    assert.equal(result.skipped.limit, 0);
    assert.ok(result.skipped.duplicate >= 3, `cycle/fragment/visited links: ${result.skipped.duplicate}`);
    assert.equal(result.robots.fetched, 1);
    assert.equal(result.robots.rulesApplied, true);
    assert.equal(typeof result.durationMs, "number");

    // The disallowed page was never fetched, and the temp tab is gone.
    assert.equal(harness.fixtureRequestCount("/crawl/private"), 0);
    const afterTabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(afterTabs.length, beforeTabs.length, "the temporary tab was closed");
    assert.equal(afterTabs.find((tab) => tab.active)?.url, beforeTabs.find((tab) => tab.active)?.url);
  });

  await t.test("maxPages stops the crawl and the caller's refs and active tab are untouched", async () => {
    await driver.callTool("navigate", { url: url("frames"), waitUntil: "load" });
    const snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    const ref = findRef(snap, 'button "Go"');

    const result = await crawl({ url: url("crawl"), maxPages: 2 });
    assert.equal(result.stoppedBy, "maxPages");
    assert.equal(result.crawled, 2);
    assert.ok(result.skipped.limit >= 1, `queued-but-unvisited pages count as limit: ${result.skipped.limit}`);

    const tabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(tabs.length, 1);
    assert.equal(tabs.find((tab) => tab.active)?.url, url("frames"), "the active tab never moved");

    // The ref minted before the crawl still resolves to its exact element.
    await driver.callTool("click_ref", { ref });
    const title = (await driver.callJson<TabInfo[]>("list_tabs")).find((tab) => tab.active)?.title ?? "";
    assert.equal(title, "first-clicked");
  });

  await t.test("MAX_TABS: crawl fails clearly when no tab is free, works again after closing one", async () => {
    const extra = await driver.callJson<{ tabId: string }>("new_tab");
    assert.match(await driver.callExpectingError("crawl", { url: url("crawl") }), /MAX_TABS \(2\)/);
    const tabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(tabs.length, 2, "the failed crawl left no tab behind");
    await driver.callTool("close_tab", { tabId: extra.tabId });
    const result = await crawl({ url: url("crawl"), maxDepth: 0 });
    assert.equal(result.crawled, 1, "with a tab free the crawl runs (depth 0 = start page only)");
    assert.equal(result.pages[0].links, 6, "links are still counted at max depth, just not followed");
  });

  await t.test("exclude filters a page out; extract text caps content per page", async () => {
    const filtered = await crawl({ url: url("crawl"), exclude: ["crawl/b"] });
    assert.ok(!filtered.pages.some((p) => p.url.endsWith("/crawl/b")), JSON.stringify(filtered.pages));
    assert.ok(filtered.skipped.filtered >= 1);

    const text = await crawl({ url: url("crawl"), maxDepth: 0, extract: "text", maxCharsPerPage: 200 });
    const content = text.pages[0].content ?? "";
    assert.match(content, /Crawl root/);
    assert.ok(content.length <= 200, `content capped at maxCharsPerPage, got ${content.length}`);
    assert.ok(!("metadata" in (text.pages[0] as CrawlPage)));
  });

  await t.test("include visits only matching discovered links; the start URL itself is always visited", async () => {
    const included = await crawl({ url: url("crawl"), include: ["crawl/a"] });
    assert.deepEqual(
      included.pages.map((p) => new URL(p.url).pathname),
      ["/crawl", "/crawl/a"],
      "root plus the one included page"
    );
    assert.ok(included.skipped.filtered > 0, `filtered count: ${JSON.stringify(included.skipped)}`);

    // Documented seed exemption: even an exclude matching the start URL
    // does not stop the explicitly-named start page from being visited.
    const excludedStart = await crawl({ url: url("crawl"), maxDepth: 0, exclude: ["crawl"] });
    assert.equal(excludedStart.crawled, 1);
    assert.equal(excludedStart.pages[0].url, url("crawl"));
  });

  await t.test("respectRobots: false actually fetches the disallowed page", async () => {
    const before = harness.fixtureRequestCount("/crawl/private");
    const result = await crawl({ url: url("crawl"), maxDepth: 1, respectRobots: false });
    assert.ok(
      result.pages.some((p) => new URL(p.url).pathname === "/crawl/private"),
      JSON.stringify(result.pages)
    );
    assert.equal(result.skipped.robots, 0);
    assert.equal(result.robots.fetched, 0);
    assert.ok(harness.fixtureRequestCount("/crawl/private") > before, "the private page was really fetched");
  });

  await t.test("timeBudgetMs stops the crawl at the budget, sleeps included", async () => {
    const result = await crawl({
      url: url("crawl"),
      timeBudgetMs: 1000,
      delayMs: 10000,
      respectRobots: false,
    });
    assert.equal(result.stoppedBy, "timeBudget");
    assert.equal(result.crawled, 1, "only the start page fits the budget");
    assert.ok(result.durationMs < 5000, `budget slicing failed, took ${result.durationMs}ms`);
  });

  await t.test("over-long discovered URLs are dropped, never visited truncated", async () => {
    const result = await crawl({ url: url("crawl/long-links"), maxDepth: 1 });
    assert.deepEqual(
      result.pages.map((p) => new URL(p.url).pathname),
      ["/crawl/long-links", "/crawl/a"]
    );
    assert.equal(result.pages[0].links, 1, "only the normal link was counted");
    assert.ok(
      result.pages.every((p) => p.url.length <= 4096 && !p.url.includes("pad=")),
      JSON.stringify(result.pages.map((p) => p.url))
    );
  });

  await t.test("progress notifications arrive when the caller supplies a token", async () => {
    const events: ProgressInfo[] = [];
    const result = await driver.callToolWithProgress("crawl", { url: url("crawl"), maxDepth: 0, delayMs: 0 }, (info) =>
      events.push(info)
    );
    assert.ok(result.content[0]?.text?.includes('"crawled": 1'));
    assert.ok(events.length >= 1, `expected progress notifications, got ${JSON.stringify(events)}`);
    assert.ok(events.every((e) => typeof e.progress === "number"));
    assert.ok(
      events.some((e) => e.progress >= 1),
      JSON.stringify(events)
    );
  });

  await t.test("aborting a crawl mid-run settles promptly and frees its temporary tab", async () => {
    const beforeTabs = await driver.callJson<TabInfo[]>("list_tabs");
    const activeBefore = beforeTabs.find((tab) => tab.active)?.tabId;
    const crawlPromise = driver
      .callJson<CrawlResult>("crawl", { url: url("crawl"), delayMs: 1500, timeBudgetMs: 60000 })
      .then(() => "completed")
      .catch((err: unknown) => `rejected: ${err instanceof Error ? err.message : String(err)}`);
    // The temp tab appears (MAX_TABS=2: our tab + the crawl's).
    const tempTab = await eventually(async () => {
      const tabs = await driver.callJson<TabInfo[]>("list_tabs").catch(() => []);
      return tabs.length === 2 ? tabs.find((tab) => tab.tabId !== activeBefore) : undefined;
    }, "the crawl temp tab to appear");
    assert.ok(tempTab, "temp tab identified");
    // A second concurrent crawl cannot get a tab while the first runs.
    assert.match(await driver.callExpectingError("crawl", { url: url("crawl") }), /MAX_TABS \(2\)/);
    // Abort by closing the temp tab out from under the crawl.
    await driver.callTool("close_tab", { tabId: tempTab.tabId });
    const outcome = await Promise.race([
      crawlPromise,
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 15000)),
    ]);
    assert.notEqual(outcome, "hung", "the aborted crawl settled promptly");
    assert.match(outcome, /rejected|aborted/i, outcome);
    const afterTabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(afterTabs.length, beforeTabs.length, "the temp tab slot was returned");
    assert.equal(afterTabs.find((tab) => tab.active)?.tabId, activeBefore, "the caller's active tab is restored");
    // And the same session can crawl again.
    const again = await crawl({ url: url("crawl"), maxDepth: 0 });
    assert.equal(again.crawled, 1);
  });

  await t.test("closing the tab during the only page load reports the crawl as aborted", async () => {
    const beforeTabs = await driver.callJson<TabInfo[]>("list_tabs");
    const activeBefore = beforeTabs.find((tab) => tab.active)?.tabId;
    const hangsBefore = harness.fixtureRequestCount("/hang");
    const crawlPromise = driver
      .callJson<CrawlResult>("crawl", { url: url("hang"), respectRobots: false, timeBudgetMs: 60000 })
      .then(() => "completed")
      .catch((err: unknown) => `rejected: ${err instanceof Error ? err.message : String(err)}`);
    // The start page is requested but never answered, so its load is in
    // flight and nothing else is queued.
    await eventually(
      async () => harness.fixtureRequestCount("/hang") > hangsBefore,
      "the crawl start page to be requested"
    );
    const tempTab = (await driver.callJson<TabInfo[]>("list_tabs")).find((tab) => tab.tabId !== activeBefore);
    assert.ok(tempTab, "temp tab identified");
    await driver.callTool("close_tab", { tabId: tempTab.tabId });
    const outcome = await Promise.race([
      crawlPromise,
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 15000)),
    ]);
    assert.notEqual(outcome, "hung", "the aborted crawl settled promptly");
    assert.match(outcome, /Crawl aborted/, outcome);
    const afterTabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(afterTabs.length, beforeTabs.length, "the temp tab slot was returned");
    assert.equal(afterTabs.find((tab) => tab.active)?.tabId, activeBefore, "the caller's active tab is restored");
    const again = await crawl({ url: url("crawl"), maxDepth: 0 });
    assert.equal(again.crawled, 1);
  });

  await t.test("a client cancellation (AbortSignal) settles a crawl and a long wait promptly", async () => {
    // The temp-tab-close test above exercises the page-closed branch; this
    // one exercises the AbortSignal branch a real host cancel produces:
    // the crawl must stop via its signal and free its temporary tab.
    const beforeTabs = await driver.callJson<TabInfo[]>("list_tabs");
    const activeBefore = beforeTabs.find((tab) => tab.active)?.tabId;
    const controller = new AbortController();
    const startedAt = Date.now();
    const crawlPromise = driver
      .callTool("crawl", { url: url("crawl"), delayMs: 1500, timeBudgetMs: 60000 }, { signal: controller.signal })
      .then(() => "completed")
      .catch((err: unknown) => `rejected: ${err instanceof Error ? err.message : String(err)}`);
    await eventually(async () => {
      const tabs = await driver.callJson<TabInfo[]>("list_tabs").catch(() => []);
      return tabs.length > beforeTabs.length ? true : undefined;
    }, "the crawl temp tab to appear");
    controller.abort();
    const outcome = await Promise.race([
      crawlPromise,
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 15000)),
    ]);
    assert.notEqual(outcome, "hung", "the cancelled crawl settled promptly instead of running to its budget");
    assert.ok(Date.now() - startedAt < 15000, "settled well inside the crawl's 60s budget");
    assert.match(outcome, /rejected|abort|cancel/i, outcome);
    const afterTabs = await eventually(async () => {
      const tabs = await driver.callJson<TabInfo[]>("list_tabs");
      return tabs.length === beforeTabs.length ? tabs : undefined;
    }, "the crawl temp tab to be freed after cancellation");
    assert.equal(afterTabs.find((tab) => tab.active)?.tabId, activeBefore);

    // A long wait cancelled the same way settles promptly, not at its
    // 30s timeout.
    const waitController = new AbortController();
    const waitStartedAt = Date.now();
    const waitPromise = driver
      .callTool(
        "wait_for_text",
        { text: "text-that-never-appears", timeoutMs: 30000 },
        { signal: waitController.signal }
      )
      .then(() => "completed")
      .catch((err: unknown) => `rejected: ${err instanceof Error ? err.message : String(err)}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    waitController.abort();
    const waitOutcome = await Promise.race([
      waitPromise,
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 10000)),
    ]);
    assert.notEqual(waitOutcome, "hung", "the cancelled wait settled promptly");
    assert.ok(Date.now() - waitStartedAt < 10000, "settled well inside the wait's 30s timeout");
    assert.match(waitOutcome, /rejected|abort|cancel/i, waitOutcome);
  });

  await t.test("bad patterns and a bad start URL are errors; the crawl-site prompt names the tool", async () => {
    assert.match(await driver.callExpectingError("crawl", { url: url("crawl"), include: ["/[/"] }), /Invalid regex/);
    assert.match(await driver.callExpectingError("crawl", { url: "file:///etc/passwd" }), /Invalid crawl start URL/);
    assert.match(await driver.callExpectingError("crawl", { url: url("crawl"), maxPages: 51 }), /maxPages|50|too_big/i);

    const prompts = await driver.listPrompts();
    assert.ok(
      prompts.some((p) => p.name === "crawl-site"),
      prompts.map((p) => p.name).join(",")
    );
    const prompt = await driver.getPrompt("crawl-site", { url: url("crawl"), maxPages: "3" });
    const text = prompt.messages[0]?.content.text ?? "";
    assert.match(text, /`crawl`/);
    assert.match(text, /maxPages 3/);
    assert.match(text, /untrusted/);
    // Out-of-range prompt arguments are rejected by the schema, not
    // handed to the crawl tool as `maxPages 0` / `1e+24`.
    await assert.rejects(driver.getPrompt("crawl-site", { url: url("crawl"), maxPages: "0" }));
    await assert.rejects(driver.getPrompt("crawl-site", { url: url("crawl"), maxPages: "999999999999999999999999" }));
  });
});
