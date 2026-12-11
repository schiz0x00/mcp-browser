// MAX_DOWNLOADS counts FILES kept on disk, not attempts: a failed download
// on one tab must never evict (and delete) a good file held by another.
// Its own file/process because config is a frozen singleton — the
// MAX_DOWNLOADS=1 harness env cannot coexist with features.test.ts's.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_DOWNLOAD_BODY } from "./harness";
import { connect } from "./mcp-client";

interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

test("mcp-browser e2e: a failed download does not evict a kept file (MAX_DOWNLOADS=1)", async (t) => {
  const harness = await startHarness({ env: { MAX_DOWNLOADS: "1" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));
  const url = (path: string) => `${harness.fixtureUrl}${path}`;

  await driver.callTool("navigate", { url: url("download") });
  await driver.callTool("click", { selector: "#dl" });
  const good = await driver.callJson<{ filename: string; contentBase64: string }>("download_file");
  assert.equal(Buffer.from(good.contentBase64, "base64").toString("utf8"), FIXTURE_DOWNLOAD_BODY);
  const tabA = (await driver.callJson<TabInfo[]>("list_tabs"))[0].tabId;

  const tabB = await driver.callJson<{ tabId: string }>("new_tab", { url: url("download") });
  await driver.callTool("click", { selector: "#broken" });
  const failed = await driver.callJson<{ error?: string }>("download_file", { tabId: tabB.tabId });
  assert.match(failed.error ?? "", /failed or was cancelled/);

  // Tab A's kept file survived tab B's failed attempt.
  const again = await driver.callJson<{ filename: string; contentBase64: string }>("download_file", {
    tabId: tabA,
  });
  assert.equal(again.filename, "report.txt");
  assert.equal(Buffer.from(again.contentBase64, "base64").toString("utf8"), FIXTURE_DOWNLOAD_BODY);
});
