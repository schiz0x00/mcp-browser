// Binary payload caps, with MAX_DOWNLOAD_BYTES set far below anything real:
// an oversized download is reported, not returned, and an oversized
// screenshot or PDF is an error.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_DOWNLOAD_BODY } from "./harness";
import { connect, eventually } from "./mcp-client";

test("mcp-browser e2e: binary payload caps", async (t) => {
  const harness = await startHarness({ env: { MAX_DOWNLOAD_BYTES: "8", NAV_TIMEOUT_MS: "4000" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));

  await driver.callTool("navigate", { url: `${harness.fixtureUrl}download` });
  await driver.callTool("click", { selector: "#dl" });
  // ONE immediate call (no poll-retry): download_file's own pending-save
  // wait must return the just-triggered download by itself.
  const result = await driver.callJson<Record<string, unknown>>("download_file");
  assert.deepEqual(result, {
    error: "Download exceeds MAX_DOWNLOAD_BYTES (8 bytes)",
    filename: "report.txt",
    sizeBytes: Buffer.byteLength(FIXTURE_DOWNLOAD_BODY),
  });

  assert.match(await driver.callExpectingError("screenshot"), /Screenshot is \d+ bytes, over MAX_DOWNLOAD_BYTES \(8\)/);
  assert.match(await driver.callExpectingError("pdf"), /PDF is \d+ bytes, over MAX_DOWNLOAD_BYTES \(8\)/);

  // A never-ending download: one download_file call settles bounded with
  // an error for THAT download — never the earlier oversized file, never
  // a hang. (Either the pending-wait deadline or the save timeout lands
  // first, depending on sub-second scheduling.)
  // The fixture page clicks the slow anchor itself on load (a Playwright
  // locator.click would wait on the never-completing download navigation).
  await driver.callTool("navigate", { url: `${harness.fixtureUrl}slow-download` });
  // Wait only until the slow request is observable in traffic (the click
  // may have timed out before Chromium registered the download); the
  // download_file call itself below stays a single bounded call.
  await eventually(async () => {
    const traffic = await driver.callJson<{ requests: { url: string }[] }>("get_traffic", {
      urlContains: "/slow-file",
    });
    return traffic.requests.length > 0 ? true : undefined;
  }, "the slow download request to appear in traffic");
  const startedAt = Date.now();
  const slow = await driver.callJson<{ filename: string; error?: string }>("download_file");
  assert.ok(Date.now() - startedAt < 15000, "the slow download settled bounded");
  assert.equal(slow.filename, "slow.txt");
  assert.match(slow.error ?? "", /still in progress|failed or was cancelled/);
});
