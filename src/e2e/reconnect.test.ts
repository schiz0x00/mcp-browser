// The browser backend going away and coming back — a container restart —
// is the recovery path a deployment depends on: readiness must report it,
// and the same MCP session must work again afterwards without the client
// doing anything.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect, eventually } from "./mcp-client";

test("mcp-browser e2e: browser backend restart", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));
  const ready = async () => (await fetch(`${harness.appUrl}/ready`)).status;

  assert.equal((await driver.callJson<{ status: number }>("navigate", { url: harness.fixtureUrl })).status, 200);
  assert.equal(await ready(), 200);

  await harness.restartBrowser();
  // The old connection is dead: record every status the probe returns and
  // require an observed 503 BEFORE the recovering 200 — accepting any 200
  // would pass on a stale cached healthy answer without the probe ever
  // noticing (or reconnecting). No tool call intervenes in this poll.
  const seen: number[] = [];
  try {
    await eventually(
      async () => {
        const status = await ready();
        seen.push(status);
        return status === 200 && seen.includes(503);
      },
      "readiness to notice the dead backend (503) and recover through the probe-triggered reconnect (200)",
      30000
    );
  } catch (err) {
    throw new Error(
      `readiness poll failed (seen: ${seen.join(",")}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  assert.ok(seen.includes(503), `expected a 503 before recovery, saw ${seen.join(",")}`);

  // Same session id, fresh browser context: the page state is gone, the session is not.
  const tabs = await driver.callJson<{ url: string }[]>("list_tabs");
  assert.deepEqual(
    tabs.map((tab) => tab.url),
    ["about:blank"]
  );
  assert.equal((await driver.callJson<{ status: number }>("navigate", { url: harness.fixtureUrl })).status, 200);

  // Restart again, this time MID-CALL: a 30s wait that can never succeed
  // must reject promptly when the backend dies under it, not run out its
  // timeout behind the dead Browser object.
  // A 30s wait that can never succeed: only the backend death can end it
  // early — and it must, rather than running out the full timeout behind
  // a dead Browser object.
  let settled = false;
  const waiting = driver
    .callTool("wait_for_text", { text: "never appears", timeoutMs: 30000 })
    .then(() => {
      settled = true;
      return "fulfilled";
    })
    .catch(() => {
      settled = true;
      return "rejected";
    });
  // Poll the server's in-flight count (the harness runs it in-process):
  // the backend must die while the wait is genuinely in flight, however
  // long dispatch takes on a loaded machine.
  const { transports } = await import("../server.js");
  await eventually(
    async () => ([...transports.values()].some((r) => r.inFlight > 0) ? true : undefined),
    "the wait_for_text POST to be in flight"
  );
  const killedAt = Date.now();
  await harness.restartBrowser();
  const outcome = await Promise.race([
    waiting,
    new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 20000)),
  ]);
  assert.equal(settled, true, "the in-flight wait settled after the backend died");
  assert.equal(outcome, "rejected", `expected a prompt rejection, got: ${outcome}`);
  assert.ok(Date.now() - killedAt < 20000, "rejected well before its 30s timeout");

  // Same driver/session recovers on a fresh context.
  const tabsAfterRestart = await driver.callJson<{ url: string }[]>("list_tabs");
  assert.deepEqual(
    tabsAfterRestart.map((tab) => tab.url),
    ["about:blank"]
  );
  assert.equal((await driver.callJson<{ status: number }>("navigate", { url: harness.fixtureUrl })).status, 200);
});
