// The rate limiter as HTTP clients meet it: a 429 with Retry-After once the
// per-IP budget is spent, counted in /metrics, and applied before auth so
// it also throttles key guessing. Its own file because the limit is read
// from the environment once, at import.
import { scrubConfigEnv } from "./test-env";
scrubConfigEnv();
process.env.API_KEY = "ratelimit-test-key-do-not-use-in-prod-0000";
process.env.CDP_URL = "http://127.0.0.1:9";
process.env.RATE_LIMIT_MAX = "5";
process.env.RATE_LIMIT_WINDOW_MS = "60000";
process.env.LOG_LEVEL = "silent";

import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { app } from "./server";

test("rate limit over HTTP", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // A different X-Forwarded-For every time: with TRUST_PROXY off (the
  // default) the header must not buy a fresh budget.
  let n = 0;
  const attempt = () =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "x-api-key": "wrong-key", "x-forwarded-for": `203.0.113.${++n}` },
    });

  for (let i = 0; i < 5; i++) assert.equal((await attempt()).status, 401, `attempt ${i + 1} is within budget`);
  const limited = await attempt();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.deepEqual(await limited.json(), { error: "rate limit exceeded" });

  // A correct key does not buy a way around the limit...
  const withKey = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "x-api-key": process.env.API_KEY as string },
  });
  assert.equal(withKey.status, 429);
  // ...and the operational endpoints are not subject to it.
  assert.equal((await fetch(`${base}/live`)).status, 200);

  const metrics = await (await fetch(`${base}/metrics`)).text();
  assert.match(metrics, /^mcp_rate_limit_hits_total 2$/m);
});
