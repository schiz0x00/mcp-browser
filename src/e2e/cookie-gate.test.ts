// With the default ALLOW_COOKIES=false, cookie values must not reach the
// model through the traffic log either — that would be the cookie tools'
// gate with a hole in it.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_COOKIE_SECRET } from "./harness";
import { connect, eventually } from "./mcp-client";

test("mcp-browser e2e: cookie values stay out of captured traffic by default", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  // The cookie tools — and the Web storage tools, which hold the same
  // kind of session secrets — are not registered at all while the gate is
  // off, so a client never even sees them.
  const names = await driver.listToolNames();
  for (const gated of [
    "set_cookies",
    "get_cookies",
    "save_state",
    "load_state",
    "get_storage",
    "set_storage",
    "evaluate",
    // Profiles need ALLOW_COOKIES *and* PROFILE_DIR; both are off here.
    "save_profile",
    "load_profile",
    "list_profiles",
    "delete_profile",
  ]) {
    assert.ok(!names.includes(gated), `${gated} must not be registered while its gate is off`);
  }

  const setCookieUrl = `${harness.fixtureUrl}set-cookie`;
  await driver.callTool("navigate", { url: setCookieUrl, waitUntil: "load" });
  // Second load: the browser now also sends the cookie back.
  await driver.callTool("navigate", { url: setCookieUrl, waitUntil: "load" });

  // Response headers are recorded asynchronously; wait until both loads'
  // headers are in the log before judging what it contains.
  const traffic = await eventually(async () => {
    const text = (await driver.callTool("get_traffic")).content[0]?.text ?? "";
    return (text.match(/"set-cookie"/g) ?? []).length >= 2 && text;
  }, "both responses' headers to be recorded");

  assert.ok(traffic.includes("REDACTED"), "the header value should be replaced by a marker");
  assert.ok(!traffic.includes(FIXTURE_COOKIE_SECRET), "the cookie value must not be captured");

  // analyze_traffic returns the same log through a different path.
  const analyzed =
    (await driver.callTool("analyze_traffic", { url: setCookieUrl, waitUntil: "load", settleMs: 300 })).content[0]
      ?.text ?? "";
  assert.ok(analyzed.includes('"set-cookie"'), "the header name should still be visible");
  assert.ok(!analyzed.includes(FIXTURE_COOKIE_SECRET), "the cookie value must not be captured");
});
