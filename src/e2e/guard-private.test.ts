// The SSRF guard with the private-IP check ON (ALLOW_PRIVATE_IPS=false),
// in its own process/harness: every other e2e harness runs with the check
// off (the fixture is on loopback), so this file is the one that proves
// the blocked-address branch in situ — a loopback fixture URL must be
// refused by the pre-check AND by the request guard layers, and nothing
// may reach the fixture server (proven with its hit counter).
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect } from "./mcp-client";

interface TrafficShape {
  url: string;
  failure?: string;
}

test("mcp-browser e2e: private-IP guard blocks loopback targets and nothing reaches the fixture", async (t) => {
  const harness = await startHarness({ env: { ALLOW_PRIVATE_IPS: "false", ALLOW_EVALUATE: "true" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  const target = `${harness.fixtureUrl}api/item`;
  assert.equal(harness.fixtureRequestCount("/api/item"), 0, "fixture untouched before the attempts");

  // The tool-initiated pre-check refuses the navigation outright.
  const navError = await driver.callExpectingError("navigate", { url: target });
  assert.match(navError, /blocked address/i, navError);
  assert.equal(harness.fixtureRequestCount("/api/item"), 0, "navigation pre-check: fixture never hit");

  // From a blank tab, a page-context fetch to the same loopback URL is
  // stopped by the request guard layers (context route / CDP Fetch).
  await driver.callTool("new_tab", {});
  const fetched = await driver.callJson<{ result: string }>("evaluate", {
    script: `fetch(${JSON.stringify(target)}).then((r) => "ok:" + r.status).catch(() => "fetch-failed")`,
  });
  assert.equal(fetched.result, "fetch-failed", "the guarded fetch must fail in the page");
  assert.equal(harness.fixtureRequestCount("/api/item"), 0, "request guard: fixture never hit");

  const traffic = await driver.callJson<{ requests: TrafficShape[] }>("get_traffic", { urlContains: "/api/item" });
  const blocked = traffic.requests.find((r) => /BLOCKED_BY_CLIENT/i.test(r.failure ?? ""));
  assert.ok(blocked, `a BLOCKED_BY_CLIENT traffic entry is expected: ${JSON.stringify(traffic.requests)}`);
});
