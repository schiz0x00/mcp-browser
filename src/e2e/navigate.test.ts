// Real end-to-end run: real Chromium (via harness.ts), the actual
// mcp-browser HTTP app in-process, driven as a real MCP client.
//
// One shared harness + one shared MCP session across all four cases below
// (booting Chromium and the app is the expensive part) — but each case that
// depends on page content re-navigates itself first rather than relying on
// declaration order, so any case still passes if run alone (e.g. via
// --test-name-pattern).
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_MARKER } from "./harness";
import { connect, pngSize } from "./mcp-client";

test("mcp-browser e2e: real Chromium + local fixture", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  await t.test("analyze_traffic returns a populated, aggregated traffic log", async () => {
    const result = await driver.callTool("analyze_traffic", { url: harness.fixtureUrl });
    const payload = JSON.parse(result.content[0]?.text ?? "{}");
    assert.equal(payload.documentStatus, 200);
    assert.ok(payload.totalRequests > 0, `expected totalRequests > 0, got ${payload.totalRequests}`);
    assert.ok(
      payload.summary?.byResourceType?.document >= 1,
      `expected >=1 document request, got ${JSON.stringify(payload.summary?.byResourceType)}`
    );
  });

  await t.test("navigate returns ok + 200", async () => {
    const result = await driver.callTool("navigate", { url: harness.fixtureUrl });
    const payload = JSON.parse(result.content[0]?.text ?? "{}");
    assert.equal(payload.ok, true);
    assert.equal(payload.status, 200);
  });

  await t.test("get_html returns the fixture's marker content", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const result = await driver.callTool("get_html", {});
    const html = result.content[0]?.text ?? "";
    assert.ok(html.includes(FIXTURE_MARKER), `expected fixture marker in HTML, got: ${html.slice(0, 200)}`);
  });

  await t.test("screenshot returns a PNG of the viewport; jpeg and clip are honored", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const result = await driver.callTool("screenshot", {});
    assert.equal(result.content[0]?.mimeType, "image/png");
    const viewport = pngSize(result.content[0]?.data ?? "");
    assert.deepEqual(viewport, { width: 1280, height: 720 }); // Playwright's default viewport

    const clipped = await driver.callTool("screenshot", { clip: { x: 0, y: 0, width: 120, height: 60 } });
    assert.deepEqual(pngSize(clipped.content[0]?.data ?? ""), { width: 120, height: 60 });

    const jpeg = await driver.callTool("screenshot", { format: "jpeg", quality: 50 });
    assert.equal(jpeg.content[0]?.mimeType, "image/jpeg");
    assert.equal(
      Buffer.from(jpeg.content[0]?.data ?? "", "base64")
        .subarray(0, 2)
        .toString("hex"),
      "ffd8"
    );
  });
});
