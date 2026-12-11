// Regression test for the export_har race: the traffic listener records a
// response's headers/MIME type asynchronously, after its status. An export
// made immediately after wait_for_response resolves must still embed the
// body and MIME type (read from the live response), not lose them to that
// recording window. (This file began as a scratch debug script during
// development; the race it exposed is worth keeping covered.)
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_API_BODY } from "./harness";
import { connect } from "./mcp-client";

test("mcp-browser e2e: export_har right after wait_for_response includes the body", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  await driver.callTool("navigate", { url: `${harness.fixtureUrl}api-data`, waitUntil: "load" });
  await driver.callJson("wait_for_response", { urlContains: "/api/item", timeoutMs: 5000 });
  const har = JSON.parse(
    (await driver.callTool("export_har", { includeBodies: true, urlContains: "/api/item" })).content[0]?.text ?? "{}"
  ) as {
    log: { entries: { response: { content: { mimeType: string; text?: string } } }[] };
  };
  assert.equal(har.log.entries.length, 1);
  assert.match(har.log.entries[0].response.content.mimeType, /application\/json/);
  assert.deepEqual(JSON.parse(har.log.entries[0].response.content.text ?? "null"), FIXTURE_API_BODY);
});
