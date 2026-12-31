// Idle reaping must never close a session underneath an in-flight POST:
// sweepIdle(+24h) during a running crawl must leave the session serving,
// and the crawl must complete. Guards the POST-side in-flight tracking in
// server.ts (the SSE-stream side is covered in http.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect, eventually } from "./mcp-client";

test("mcp-browser e2e: idle sweep during an in-flight crawl does not reap the session", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));
  const { sweepIdle, transports } = await import("../server.js");

  assert.equal((await driver.callJson<{ status: number }>("navigate", { url: harness.fixtureUrl })).status, 200);
  const sessionId = [...transports.keys()][0];
  assert.ok(sessionId !== undefined, "a registered session exists");

  // A crawl slow enough (1.2s politeness between pages) to still be
  // running when the sweep lands.
  const crawling = driver
    .callJson<{ crawled: number }>("crawl", {
      url: `${harness.fixtureUrl}crawl`,
      delayMs: 1200,
      timeBudgetMs: 60000,
    })
    .then((result) => ({ ok: true as const, result }))
    .catch((err: unknown) => ({ ok: false as const, err: err instanceof Error ? err.message : String(err) }));
  // Poll the server's own in-flight count rather than sleeping: the
  // sweep below must land while the crawl POST is genuinely in flight.
  await eventually(
    async () => ((transports.get(sessionId)?.inFlight ?? 0) > 0 ? true : undefined),
    "the crawl POST to be in flight"
  );

  sweepIdle(Date.now() + 24 * 60 * 60 * 1000);
  assert.ok(transports.has(sessionId), "the in-flight session was not reaped");

  const outcome = await crawling;
  assert.ok(outcome.ok, `the crawl completed: ${JSON.stringify(outcome)}`);
  assert.ok(outcome.ok && outcome.result.crawled >= 1);
  // And the session still serves calls afterwards.
  assert.equal((await driver.callJson<{ status: number }>("navigate", { url: harness.fixtureUrl })).status, 200);
});
