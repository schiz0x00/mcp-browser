// Real end-to-end run of the multi-tab tools: new_tab/list_tabs/
// switch_tab/close_tab, per-tab traffic/console isolation, and the
// screenshot fullPage extension — against the same real-Chromium +
// local-fixture harness navigate.test.ts/snapshot.test.ts use. See
// harness.ts's module comment for why "../server" isn't a top-level import
// here either (startHarness() does it for us).
//
// One shared harness + one shared MCP session across all cases below
// (booting Chromium and the app is the expensive part). Each case
// re-establishes the tab state it needs rather than trusting declaration
// order, so any case still passes run alone (e.g. via --test-name-pattern) —
// same rationale as the other e2e files.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startHarness, getFreePort, FIXTURE_CONSOLE_MARKER } from "./harness";
import { connect, eventually, pngSize } from "./mcp-client";

interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

/** Close every tab but the first, returning whatever's left. Used to give
 * each case a known starting point regardless of what an earlier case (or
 * none, if run alone) left open. */
async function trimToOneTab(driver: Awaited<ReturnType<typeof connect>>): Promise<TabInfo[]> {
  const tabs = JSON.parse((await driver.callTool("list_tabs", {})).content[0]?.text ?? "[]") as TabInfo[];
  for (const tab of tabs.slice(1)) {
    await driver.callTool("close_tab", { tabId: tab.tabId });
  }
  return JSON.parse((await driver.callTool("list_tabs", {})).content[0]?.text ?? "[]") as TabInfo[];
}

/** A local page taller than one viewport, so a fullPage screenshot actually
 * differs in size from a viewport-only one. Not served by harness.ts's
 * fixture (that page is small enough to fit in a single viewport) — a small
 * standalone http server here instead, reachable the same way the harness's
 * own fixture is (ALLOW_PRIVATE_IPS=true is already set by startHarness()). */
async function startTallPageServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const port = await getFreePort();
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      `<!doctype html><html><body style="margin:0">${'<p style="height:400px;margin:0">tall</p>'.repeat(
        10
      )}</body></html>`
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("mcp-browser e2e: multi-tab", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  await t.test("new_tab opens a second tab; list_tabs shows both; switch_tab moves the active tab", async () => {
    const before = JSON.parse((await driver.callTool("list_tabs", {})).content[0]?.text ?? "[]") as TabInfo[];
    assert.equal(before.length, 1, `expected exactly one tab in a fresh session, got ${JSON.stringify(before)}`);
    const firstTabId = before[0].tabId;

    const newTabResult = JSON.parse(
      (await driver.callTool("new_tab", { url: harness.fixtureUrl })).content[0]?.text ?? "{}"
    );
    assert.equal(newTabResult.ok, true);
    const secondTabId = newTabResult.tabId as string;
    assert.notEqual(secondTabId, firstTabId, "new_tab should mint a different tabId");

    const afterOpen = JSON.parse((await driver.callTool("list_tabs", {})).content[0]?.text ?? "[]") as TabInfo[];
    assert.equal(afterOpen.length, 2, `expected 2 tabs after new_tab, got ${JSON.stringify(afterOpen)}`);
    const activeAfterOpen = afterOpen.find((tab) => tab.active);
    assert.equal(activeAfterOpen?.tabId, secondTabId, "new_tab should make the new tab active");

    const switchResult = JSON.parse(
      (await driver.callTool("switch_tab", { tabId: firstTabId })).content[0]?.text ?? "{}"
    );
    assert.equal(switchResult.ok, true);

    const afterSwitch = JSON.parse((await driver.callTool("list_tabs", {})).content[0]?.text ?? "[]") as TabInfo[];
    const activeAfterSwitch = afterSwitch.find((tab) => tab.active);
    assert.equal(activeAfterSwitch?.tabId, firstTabId, "switch_tab should move the active tab back to the first tab");
  });

  await t.test("close_tab refuses to close the last remaining tab", async () => {
    const remaining = await trimToOneTab(driver);
    assert.equal(remaining.length, 1, `expected exactly one tab left, got ${JSON.stringify(remaining)}`);

    let threw: unknown;
    try {
      await driver.callTool("close_tab", { tabId: remaining[0].tabId });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof Error, "expected closing the last remaining tab to throw");
    assert.match(String((threw as Error).message), /last remaining tab/i);
  });

  await t.test("switch_tab and close_tab reject an unknown tabId and change nothing", async () => {
    const before = await driver.callJson<TabInfo[]>("list_tabs");
    assert.match(await driver.callExpectingError("switch_tab", { tabId: "no-such-tab" }), /Unknown tabId/);
    assert.match(await driver.callExpectingError("close_tab", { tabId: "no-such-tab" }), /Unknown tabId/);
    const after = await driver.callJson<TabInfo[]>("list_tabs");
    assert.deepEqual(
      after.map((tab) => ({ tabId: tab.tabId, active: tab.active })),
      before.map((tab) => ({ tabId: tab.tabId, active: tab.active })),
      "tab count and active tab are unchanged after unknown-tabId switch/close"
    );
  });

  await t.test("traffic and console are isolated per tab", async () => {
    const solo = await trimToOneTab(driver);
    const tabA = solo[0].tabId;

    await driver.callTool("clear_traffic", {});
    await driver.callTool("navigate", { url: harness.fixtureUrl }); // populates tab A's traffic + console

    const newTabResult = JSON.parse((await driver.callTool("new_tab", {})).content[0]?.text ?? "{}");
    const tabB = newTabResult.tabId as string; // fresh, never navigated, now active

    const trafficA = JSON.parse((await driver.callTool("get_traffic", { tabId: tabA })).content[0]?.text ?? "{}");
    const trafficB = JSON.parse((await driver.callTool("get_traffic", { tabId: tabB })).content[0]?.text ?? "{}");
    assert.ok(
      trafficA.totalRequests > 0,
      `expected tab A to have traffic from its navigation, got ${trafficA.totalRequests}`
    );
    assert.equal(
      trafficB.totalRequests,
      0,
      `expected tab B (never navigated) to have no traffic, got ${trafficB.totalRequests}`
    );

    const consoleA = JSON.parse((await driver.callTool("console_log", { tabId: tabA })).content[0]?.text ?? "[]") as {
      text: string;
    }[];
    const consoleB = JSON.parse((await driver.callTool("console_log", { tabId: tabB })).content[0]?.text ?? "[]") as {
      text: string;
    }[];
    assert.ok(
      consoleA.some((e) => e.text === FIXTURE_CONSOLE_MARKER),
      `expected tab A's console to include the fixture marker, got ${JSON.stringify(consoleA)}`
    );
    assert.equal(
      consoleB.length,
      0,
      `expected tab B (never navigated) to have no console events, got ${JSON.stringify(consoleB)}`
    );

    await driver.callTool("close_tab", { tabId: tabB }); // leave a clean single-tab state behind
  });

  await t.test("tabId routing: insight and download tools act on the named tab, not the active one", async () => {
    const solo = await trimToOneTab(driver);
    const tabA = solo[0].tabId;

    // Tab B loads the api-data page (fetches /api/item + /binary); tab A
    // becomes active again with a different page, so every call below
    // proves its tabId routed to B rather than silently using A.
    const tabB = (
      await driver.callJson<{ tabId: string }>("new_tab", {
        url: `${harness.fixtureUrl}api-data`,
        waitUntil: "load",
      })
    ).tabId;
    const entry = await eventually(async () => {
      const traffic = await driver.callJson<{ requests: { id: number; url: string }[] }>("get_traffic", {
        tabId: tabB,
        urlContains: "/api/item",
      });
      return traffic.requests[0];
    }, "tab B's /api/item traffic entry");
    await driver.callTool("switch_tab", { tabId: tabA });
    await driver.callTool("navigate", { url: harness.fixtureUrl });

    const body = await driver.callJson<{ status: number; mimeType: string }>("get_response_body", {
      id: entry.id,
      tabId: tabB,
    });
    assert.equal(body.status, 200);
    assert.match(body.mimeType, /application\/json/);

    const discovered = await driver.callJson<{ endpoints: { pathTemplate: string }[] }>("discover_api", {
      tabId: tabB,
    });
    assert.ok(
      discovered.endpoints.some((e) => e.pathTemplate.includes("/api/item")),
      JSON.stringify(discovered)
    );

    const har = await driver.callJson<{ log: { entries: { request: { url: string } }[] } }>("export_har", {
      tabId: tabB,
    });
    assert.ok(
      har.log.entries.some((e) => e.request.url.includes("/api/item")),
      "tab B's traffic exported"
    );

    const snippet = await driver.callTool("export_request", { id: entry.id, tabId: tabB, format: "curl" });
    assert.ok((snippet.content[0]?.text ?? "").includes("/api/item"), "tab B's request exported");

    const replayed = await driver.callJson<{ status: number }>("replay_request", { id: entry.id, tabId: tabB });
    assert.equal(replayed.status, 200, "replayed in tab B's page context");

    const audit = await driver.callJson<{ url: string }>("audit_page", { tabId: tabB });
    assert.ok(audit.url.includes("api-data"), `audit read tab B: ${audit.url}`);

    const perf = await driver.callJson<{ url: string }>("performance_metrics", { tabId: tabB });
    assert.ok(perf.url.includes("api-data"), `performance read tab B: ${perf.url}`);

    // Download on B, then read it back by tabId while A is active.
    await driver.callTool("switch_tab", { tabId: tabB });
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}download` });
    await driver.callTool("click", { selector: "#dl" });
    const downloaded = await driver.callJson<{ filename: string; contentBase64: string }>("download_file", {
      tabId: tabB,
    });
    await driver.callTool("switch_tab", { tabId: tabA });
    const reread = await driver.callJson<{ filename: string; contentBase64: string }>("download_file", {
      tabId: tabB,
    });
    assert.equal(reread.filename, downloaded.filename);
    assert.equal(reread.contentBase64, downloaded.contentBase64);

    // clear_traffic on B leaves A's log untouched.
    await driver.callJson("clear_traffic", { tabId: tabB });
    const trafficB = await driver.callJson<{ totalRequests: number }>("get_traffic", { tabId: tabB });
    const trafficA = await driver.callJson<{ totalRequests: number }>("get_traffic", { tabId: tabA });
    assert.equal(trafficB.totalRequests, 0);
    assert.ok(trafficA.totalRequests > 0, "tab A's log survives tab B's clear");

    await driver.callTool("close_tab", { tabId: tabB });
  });

  await t.test("screenshot fullPage captures the whole scroll height, not just the viewport", async () => {
    const tall = await startTallPageServer();
    try {
      await driver.callTool("navigate", { url: tall.url });
      const small = await driver.callTool("screenshot", {});
      const full = await driver.callTool("screenshot", { fullPage: true });
      assert.equal(small.content[0]?.mimeType, "image/png");
      assert.equal(full.content[0]?.mimeType, "image/png");

      const viewport = pngSize(small.content[0]?.data ?? "");
      const page = pngSize(full.content[0]?.data ?? "");
      assert.equal(page.width, viewport.width);
      // The page is ten 400px rows: far taller than any viewport.
      assert.equal(page.height, 4000);
      assert.ok(viewport.height < page.height, JSON.stringify({ viewport, page }));
    } finally {
      await tall.close();
    }
  });
});
