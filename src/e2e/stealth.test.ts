// Stealth-backend E2E placeholder (P2). Unlike navigate.test.ts, this does
// NOT launch a local Chromium via harness.ts: the entire point is exercising
// a REAL stealth CDP backend (the CloakBrowser docker image) against a live
// fingerprinting target, which only means something against that real
// backend — not a vanilla local Chromium. So this stays a documented,
// gated placeholder: skipped by default, and only runs when pointed at an
// already-running stealth backend.
//
// Run manually against a live CloakBrowser instance:
//   RUN_STEALTH_E2E=1 CDP_URL=ws://127.0.0.1:9223 pnpm run e2e:stealth
//
// node:test has no conditional form of test.skip() (it always skips), so
// the gate is expressed via the `skip` option instead — same "skipped
// unless RUN_STEALTH_E2E=1" contract, applied through the option that can
// actually be conditional.
import test from "node:test";
import assert from "node:assert/strict";
import { getFreePort } from "./harness";
import { connect } from "./mcp-client";

const RUN = process.env.RUN_STEALTH_E2E === "1";

test("stealth E2E gated by RUN_STEALTH_E2E=1", { skip: !RUN }, async (t) => {
  if (!process.env.CDP_URL) {
    throw new Error("RUN_STEALTH_E2E=1 requires CDP_URL to point at a running stealth CDP backend");
  }
  const targetUrl = process.env.STEALTH_TARGET_URL || "https://bot.sannysoft.com/";

  const appPort = await getFreePort();
  process.env.API_KEY = `stealth-e2e-${"x".repeat(24)}`;
  process.env.PORT = String(appPort);
  // CDP_URL is left as whatever the caller set — this test does not launch
  // or manage a browser, only points the app at one that already exists.

  const { app, transports, shutdown } = await import("../server");
  const appServer = await new Promise<import("node:http").Server>((resolve, reject) => {
    const s = app.listen(appPort, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  t.after(async () => {
    for (const record of transports.values()) {
      await record.transport.close().catch(() => {});
    }
    await shutdown().catch(() => {});
    await new Promise((resolve) => appServer.close(resolve));
  });

  const driver = await connect({ url: `http://127.0.0.1:${appPort}/mcp`, apiKey: process.env.API_KEY });
  t.after(() => driver.close().catch(() => {}));

  await driver.callTool("navigate", { url: targetUrl });
  const result = await driver.callTool("get_html", {});
  const html = result.content[0]?.text ?? "";
  assert.ok(html.length > 0, "expected non-empty HTML from stealth target");
  assert.match(html, /<html/i);
});
