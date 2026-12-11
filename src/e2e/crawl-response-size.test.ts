// The crawl response-size bound under the smallest legal cap (1024): with
// a start URL far longer than the cap, the final verification must shrink
// startUrl (and the first record) until the result fits — the JSON the
// model receives is complete and parseable, never mid-string truncated,
// and the crawl reports stoppedBy responseSize once later pages no
// longer fit. Its own file/process because config is a frozen singleton
// (the MAX_RESPONSE_BYTES=1024 env cannot coexist with crawl.test.ts's).
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect } from "./mcp-client";

interface CrawlResult {
  startUrl: string;
  pages: { url: string }[];
  crawled: number;
  stoppedBy: string;
}

test("mcp-browser e2e: crawl result stays valid JSON under a tiny MAX_RESPONSE_BYTES", async (t) => {
  const harness = await startHarness({ env: { MAX_RESPONSE_BYTES: "1024" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const longStart = `${harness.fixtureUrl}crawl?pad=${"x".repeat(1500)}`;
  // callJson parses the payload: a byte-truncated (invalid JSON) result
  // would throw here instead of returning a CrawlResult.
  const result = await driver.callJson<CrawlResult>("crawl", { url: longStart, delayMs: 0 });
  const pretty = JSON.stringify(result, null, 2);
  assert.ok(Buffer.byteLength(pretty, "utf8") <= 1024, `result fits the cap: ${pretty.length} chars`);
  assert.ok(result.pages.length >= 1, "the first page is still recorded");
  assert.ok(result.startUrl.length < longStart.length, "the over-cap startUrl was shortened to fit");
});
