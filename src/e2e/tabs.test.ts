// Real end-to-end run of the P4 multi-tab tools: new_tab/list_tabs/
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
import { connect } from "./mcp-client";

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
      `<!doctype html><html><body style="margin:0">${"<p style=\"height:400px;margin:0\">tall</p>".repeat(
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

  await t.test("traffic and console are isolated per tab", async () => {
    const solo = await trimToOneTab(driver);
    const tabA = solo[0].tabId;

    await driver.callTool("clear_traffic", {});
    await driver.callTool("navigate", { url: harness.fixtureUrl }); // populates tab A's traffic + console

    const newTabResult = JSON.parse((await driver.callTool("new_tab", {})).content[0]?.text ?? "{}");
    const tabB = newTabResult.tabId as string; // fresh, never navigated, now active

    const trafficA = JSON.parse((await driver.callTool("get_traffic", { tabId: tabA })).content[0]?.text ?? "{}");
    const trafficB = JSON.parse((await driver.callTool("get_traffic", { tabId: tabB })).content[0]?.text ?? "{}");
    assert.ok(trafficA.totalRequests > 0, `expected tab A to have traffic from its navigation, got ${trafficA.totalRequests}`);
    assert.equal(
      trafficB.totalRequests,
      0,
      `expected tab B (never navigated) to have no traffic, got ${trafficB.totalRequests}`
    );

    const consoleA = JSON.parse(
      (await driver.callTool("console_log", { tabId: tabA })).content[0]?.text ?? "[]"
    ) as { text: string }[];
    const consoleB = JSON.parse(
      (await driver.callTool("console_log", { tabId: tabB })).content[0]?.text ?? "[]"
    ) as { text: string }[];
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

  await t.test("screenshot fullPage returns a larger PNG than the default viewport screenshot", async () => {
    const tall = await startTallPageServer();
    try {
      await driver.callTool("navigate", { url: tall.url });
      const small = await driver.callTool("screenshot", {});
      const full = await driver.callTool("screenshot", { fullPage: true });
      assert.equal(small.content[0]?.mimeType, "image/png");
      assert.equal(full.content[0]?.mimeType, "image/png");

      const smallBytes = Buffer.from(small.content[0]?.data ?? "", "base64").length;
      const fullBytes = Buffer.from(full.content[0]?.data ?? "", "base64").length;
      assert.ok(
        fullBytes > smallBytes,
        `expected fullPage screenshot (${fullBytes}b) to be larger than the viewport screenshot (${smallBytes}b)`
      );
    } finally {
      await tall.close();
    }
  });
});
