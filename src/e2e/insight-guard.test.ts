// Round-4 insight tools under a restrictive harness: URL_ALLOWLIST=127.0.0.1
// (replay_request must refuse a blocked-host URL override before sending
// anything — proven with a counting server) and MAX_POST_BODY_BYTES=32
// (a truncated captured body must be refused for replay unless the caller
// supplies the full body). One harness carries both envs: the counting
// server is only ever reached as 127.0.0.1, which the allowlist admits.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startHarness } from "./harness";
import { connect, eventually } from "./mcp-client";

interface TrafficEntryShape {
  id: number;
  method: string;
  url: string;
  status?: number;
  postBodyTruncated?: boolean;
}

interface ReplayResult {
  status: number;
  trafficId: number;
  body?: string;
}

async function startCountingServer(): Promise<{
  port: number;
  hits: Map<string, number>;
  close: () => Promise<void>;
}> {
  const hits = new Map<string, number>();
  const count = (path: string) => hits.set(path, (hits.get(path) ?? 0) + 1);
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
      count(path);
      // Permissive CORS (echoing the request origin, credentials on) so
      // cross-origin replays between two counting servers are readable.
      res.setHeader("access-control-allow-origin", String(req.headers.origin ?? "*"));
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader("access-control-allow-headers", "*");
      res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }
      if (path === "/echo-auth") {
        res.setHeader("content-type", "application/json").end(
          JSON.stringify({
            authorization: req.headers.authorization ?? null,
            apiKey: req.headers["x-api-key"] ?? null,
            csrfToken: req.headers["x-csrf-token"] ?? null,
            xsrfToken: req.headers["x-xsrf-token"] ?? null,
            sessionToken: req.headers["x-session-token"] ?? null,
            sessionId: req.headers["x-session-id"] ?? null,
          })
        );
        return;
      }
      if (path === "/auth-page") {
        res
          .setHeader("content-type", "text/html")
          .end(
            `<!doctype html><html><body><div id="done"></div><script>` +
              `fetch("/echo-auth", { headers: { authorization: "Bearer CAPTUREDSECRET", "x-api-key": "APISECRET", "x-csrf-token": "CSRFSECRET", "x-xsrf-token": "XSRFSECRET", "x-session-token": "SESSSECRET", "x-session-id": "SESSIDSECRET" } })` +
              `.then(() => { document.getElementById("done").textContent = "auth:done"; })` +
              `.catch(() => { document.getElementById("done").textContent = "auth:failed"; });` +
              `</script></body></html>`
          );
        return;
      }
      if (path === "/allowed-echo") {
        res.setHeader("content-type", "application/json").end(JSON.stringify({ ok: true }));
        return;
      }
      if (path === "/blocked-echo") {
        res.setHeader("content-type", "application/json").end(JSON.stringify({ ok: true, reached: "blocked-host" }));
        return;
      }
      if (path === "/redirect-blocked") {
        const port = (server.address() as AddressInfo).port;
        res.setHeader("location", `http://localhost:${port}/blocked-echo`).statusCode = 302;
        res.end();
        return;
      }
      if (path === "/login-echo") {
        for await (const _chunk of req) {
          // drain the (long) body; the content itself is not the point
        }
        res.setHeader("content-type", "application/json").end(JSON.stringify({ ok: true }));
        return;
      }
      if (path === "/truncated") {
        res
          .setHeader("content-type", "text/html")
          .end(
            `<!doctype html><html><body><div id="done"></div><script>` +
              `fetch("/login-echo", { method: "POST", headers: { "content-type": "application/json" },` +
              ` body: JSON.stringify({ username: "a-very-long-username-for-truncation",` +
              ` note: "x".repeat(200) }) })` +
              `.then(() => { document.getElementById("done").textContent = "truncated:done"; })` +
              `.catch(() => { document.getElementById("done").textContent = "truncated:failed"; });` +
              `</script></body></html>`
          );
        return;
      }
      res
        .setHeader("content-type", "text/html")
        .end(
          `<!doctype html><html><body>` +
            `<button id="go" onclick="fetch('/allowed-echo')` +
            `.then((r) => r.json())` +
            `.then(() => { document.getElementById('out').textContent = 'allowed:ok'; })` +
            `.catch(() => { document.getElementById('out').textContent = 'allowed:failed'; })">Go</button>` +
            `<div id="out"></div></body></html>`
        );
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    hits,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("mcp-browser e2e: replay under URL_ALLOWLIST and a tiny MAX_POST_BODY_BYTES", async (t) => {
  const harness = await startHarness({ env: { URL_ALLOWLIST: "127.0.0.1", MAX_POST_BODY_BYTES: "32" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  const counting = await startCountingServer();
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
    await counting.close();
  });
  const hitsFor = (path: string) => counting.hits.get(path) ?? 0;
  const base = `http://127.0.0.1:${counting.port}`;

  await t.test("a replay to a blocked host is refused by assertUrlAllowed and never sent", async () => {
    await driver.callTool("navigate", { url: `${base}/`, waitUntil: "load" });
    await driver.callTool("click", { selector: "#go" });
    await driver.callTool("wait_for_text", { text: "allowed:ok", timeoutMs: 10000 });
    assert.equal(hitsFor("/allowed-echo"), 1);

    const entry = (
      await driver.callJson<{ requests: TrafficEntryShape[] }>("get_traffic", {
        urlContains: "/allowed-echo",
      })
    ).requests.find((e) => e.status === 200);
    assert.ok(entry, "the allowed fetch is in the traffic log");

    const err = await driver.callExpectingError("replay_request", {
      id: entry.id,
      url: `http://localhost:${counting.port}/blocked-echo`,
    });
    assert.match(err, /URL_ALLOWLIST/);
    assert.equal(hitsFor("/blocked-echo"), 0, "the blocked host must never receive the replay");
    assert.equal(hitsFor("/allowed-echo"), 1, "nor the allowed one a second time");
    const blockedTraffic = await driver.callJson<{ totalRequests: number }>("get_traffic", {
      urlContains: "blocked-echo",
    });
    assert.equal(blockedTraffic.totalRequests, 0, "no request was made, so nothing was logged");

    // The same replay without the override goes through (and is logged).
    const replayed = await driver.callJson<ReplayResult>("replay_request", { id: entry.id });
    assert.equal(replayed.status, 200);
    assert.equal(hitsFor("/allowed-echo"), 2);
    assert.ok(replayed.trafficId > entry.id);
  });

  await t.test("a replay whose redirect hop is guard-blocked names the guard cause, not CORS", async () => {
    await driver.callTool("navigate", { url: `${base}/`, waitUntil: "load" });
    await driver.callTool("click", { selector: "#go" });
    await driver.callTool("wait_for_text", { text: "allowed:ok", timeoutMs: 10000 });
    const entry = (
      await driver.callJson<{ requests: TrafficEntryShape[] }>("get_traffic", {
        urlContains: "/allowed-echo",
      })
    ).requests.find((e) => e.status === 200);
    assert.ok(entry, "the allowed fetch is in the traffic log");

    // The override URL itself is allowlisted; its redirect hop to the
    // blocked host is not. The fetch failure must be reported as the
    // guard/network cause the traffic log shows — not a CORS lecture.
    const err = await driver.callExpectingError("replay_request", {
      id: entry.id,
      url: `${base}/redirect-blocked`,
    });
    assert.match(err, /guard-blocked|traffic log/, err);
    assert.equal(hitsFor("/redirect-blocked"), 1, "the allowlisted first hop was reached");
    assert.equal(hitsFor("/blocked-echo"), 0, "the blocked redirect target was never fetched");
  });

  await t.test("a truncated captured body is refused without an override, and replayable with one", async () => {
    await driver.callTool("navigate", { url: `${base}/truncated`, waitUntil: "load" });
    await driver.callTool("wait_for_text", { text: "truncated:done", timeoutMs: 10000 });
    assert.equal(hitsFor("/login-echo"), 1);

    const entry = await eventually(async () => {
      const found = (
        await driver.callJson<{ requests: TrafficEntryShape[] }>("get_traffic", { urlContains: "/login-echo" })
      ).requests.find((e) => e.method === "POST" && e.status === 200);
      return found?.postBodyTruncated === true ? found : undefined;
    }, "the POST entry to be recorded as truncated");
    assert.equal(entry.postBodyTruncated, true);

    const err = await driver.callExpectingError("replay_request", { id: entry.id });
    assert.match(err, /truncated/);
    assert.match(err, /MAX_POST_BODY_BYTES/);
    assert.equal(hitsFor("/login-echo"), 1, "the refused replay must not reach the server");

    const replayed = await driver.callJson<ReplayResult>("replay_request", {
      id: entry.id,
      body: JSON.stringify({ username: "override" }),
    });
    assert.equal(replayed.status, 200);
    assert.equal(hitsFor("/login-echo"), 2, "the supplied full body replays normally");
  });

  await t.test("a cross-origin replay strips captured credentials unless re-supplied", async () => {
    const second = await startCountingServer();
    t.after(async () => {
      await second.close();
    });
    await driver.callTool("navigate", { url: `${base}/auth-page`, waitUntil: "load" });
    await driver.callTool("wait_for_text", { text: "auth:done", timeoutMs: 10000 });
    const entry = await eventually(async () => {
      const found = (
        await driver.callJson<{ requests: { id: number; url: string; status?: number }[] }>("get_traffic", {
          urlContains: "/echo-auth",
        })
      ).requests.find((e) => e.url.startsWith(base) && e.status === 200);
      return found;
    }, "the captured authorized fetch to be recorded");

    const crossOriginUrl = `http://127.0.0.1:${second.port}/echo-auth`;
    const stripped = await driver.callJson<ReplayResult>("replay_request", { id: entry.id, url: crossOriginUrl });
    assert.equal(stripped.status, 200, stripped.body);
    const strippedBody = JSON.parse(stripped.body ?? "{}") as {
      authorization: unknown;
      apiKey: unknown;
      csrfToken: unknown;
      xsrfToken: unknown;
      sessionToken: unknown;
      sessionId: unknown;
    };
    assert.equal(strippedBody.authorization, null, "captured Authorization must not cross origins");
    assert.equal(strippedBody.apiKey, null, "captured API key must not cross origins");
    // The broader credential-name definition: CSRF/session-flavoured
    // headers are credentials too and must not cross origins either.
    assert.equal(strippedBody.csrfToken, null, "captured X-CSRF-Token must not cross origins");
    assert.equal(strippedBody.xsrfToken, null, "captured X-XSRF-Token must not cross origins");
    assert.equal(strippedBody.sessionToken, null, "captured X-Session-Token must not cross origins");
    assert.equal(strippedBody.sessionId, null, "captured X-Session-Id must not cross origins");

    const explicit = await driver.callJson<ReplayResult>("replay_request", {
      id: entry.id,
      url: crossOriginUrl,
      headers: { Authorization: "Bearer explicit-token" },
    });
    assert.equal(explicit.status, 200, explicit.body);
    const explicitBody = JSON.parse(explicit.body ?? "{}") as { authorization: unknown };
    assert.equal(explicitBody.authorization, "Bearer explicit-token", "explicitly re-supplied headers still send");
  });
});
