// HTTP-layer checks that need no browser: auth, rate-limit ordering, MCP
// session lifecycle status codes, error bodies and the operational
// endpoints. The app is pointed at a CDP port nothing listens on, which also
// covers "backend down" behavior.
import { scrubConfigEnv } from "./test-env";
scrubConfigEnv();
process.env.API_KEY = "http-test-dummy-key-do-not-use-in-prod-000";
process.env.CDP_URL = "http://127.0.0.1:9"; // discard port: connection refused
process.env.CDP_CONNECT_TIMEOUT_MS = "2000";
process.env.MAX_SESSIONS = "2";
process.env.MAX_UPLOAD_TOTAL_BYTES = "1024";
process.env.LOG_LEVEL = "silent";

import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { app, concurrentMcpPostsInFlight, transports, sweepIdle } from "./server";
import { connect } from "./e2e/mcp-client";

const API_KEY = process.env.API_KEY as string;
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "http-test", version: "0" } },
};

test("HTTP layer (no browser)", async (t) => {
  // Bound on all interfaces so the concurrent-post bound can be held from
  // several source IPs (127.0.0.1/.2/.3 are all loopback on Linux).
  const server = app.listen(0, "0.0.0.0");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    for (const record of transports.values()) await record.transport.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-api-key": API_KEY,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  await t.test("/live is 200; /ready and /health are 503 while the backend is down", async () => {
    assert.equal((await fetch(`${base}/live`)).status, 200);
    for (const path of ["/ready", "/health"]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, sessions: 0 });
    }
  });

  await t.test("probe paths bypass auth only for GET/HEAD, matched case/slash-insensitively", async () => {
    // Express routing is case-insensitive and non-strict, so the bypass
    // follows the same spelling rules instead of demanding exact "/live".
    assert.equal((await fetch(`${base}/LIVE`)).status, 200);
    assert.equal((await fetch(`${base}/live/`)).status, 200);
    assert.equal((await fetch(`${base}/live`, { method: "HEAD" })).status, 200);
    // Any other method authenticates like every other path: an
    // unauthenticated POST to a probe path must NOT skip auth+rate-limit
    // and reach the body parser (the old path-only bypass allowed that).
    const postProbe = await fetch(`${base}/live`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(postProbe.status, 401);
    assert.deepEqual(await postProbe.json(), { error: "unauthorized" });
    const authed = await fetch(`${base}/live`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": API_KEY },
      body: "{}",
    });
    assert.equal(authed.status, 404, "authenticated POST to a GET-only probe route is a plain 404");
  });

  await t.test("/metrics serves Prometheus text without auth", async () => {
    const res = await fetch(`${base}/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    assert.match(await res.text(), /# TYPE mcp_tool_calls_total counter/);
  });

  await t.test("missing or wrong API key is 401, before the body is parsed", async () => {
    // Malformed JSON *as JSON*: if the body parser ran first this would be a 400.
    const malformed = { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" };
    assert.equal((await fetch(`${base}/mcp`, malformed)).status, 401);
    const wrongKey = await fetch(`${base}/mcp`, {
      ...malformed,
      headers: { ...malformed.headers, "x-api-key": "x".repeat(40) },
    });
    assert.equal(wrongKey.status, 401);
    assert.deepEqual(await wrongKey.json(), { error: "unauthorized" });
  });

  await t.test("malformed JSON is a 400 with a JSON body, not an HTML error page", async () => {
    const res = await post("{not json");
    assert.equal(res.status, 400);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.equal(body.error.message, "Malformed request body");
    assert.equal(body.error.code, -32700);
  });

  await t.test("an oversized body is a 413", async () => {
    // MAX_UPLOAD_TOTAL_BYTES=1024 above puts the body limit just over 1 MiB.
    const res = await post({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/list",
      params: { pad: "x".repeat(2 * 1024 * 1024) },
    });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error.message, "Request body too large");
  });

  await t.test("a non-initialize request without a session id is 400", async () => {
    const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(res.status, 400);
  });

  await t.test("an unknown session id is 404 on POST, GET and DELETE", async () => {
    const headers = { "mcp-session-id": "00000000-0000-0000-0000-000000000000" };
    const gone = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, headers);
    assert.equal(gone.status, 404);
    assert.equal((await gone.json()).error.code, -32001);
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${base}/mcp`, { method, headers: { ...headers, "x-api-key": API_KEY } });
      assert.equal(res.status, 404, `${method} with an unknown session`);
    }
    const noSession = await fetch(`${base}/mcp`, { headers: { "x-api-key": API_KEY } });
    assert.equal(noSession.status, 400);
  });

  await t.test("unknown paths are a JSON 404 (behind auth)", async () => {
    assert.equal((await fetch(`${base}/nope`)).status, 401);
    const res = await fetch(`${base}/nope`, { headers: { "x-api-key": API_KEY } });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "not found" });
  });

  await t.test("x-request-id is echoed when well-formed and replaced when not", async () => {
    const ok = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "x-request-id": "abc-123" });
    assert.equal(ok.headers.get("x-request-id"), "abc-123");
    const bad = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "x-request-id": "a b<script>" });
    assert.match(bad.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
  });

  await t.test("a real MCP client can initialize and list tools with the backend down", async () => {
    const driver = await connect({ url: `${base}/mcp`, apiKey: API_KEY });
    try {
      const names = await driver.listToolNames();
      assert.ok(names.includes("navigate") && names.includes("snapshot"), `got ${names.join(",")}`);
      // Gated tools are not registered at all unless their flag is on.
      for (const gated of [
        "evaluate",
        "set_cookies",
        "get_cookies",
        "save_state",
        "load_state",
        "get_storage",
        "set_storage",
      ]) {
        assert.ok(!names.includes(gated), `${gated} must not be listed by default`);
      }
      assert.equal(names.length, 55);

      // A tool call fails cleanly (as a tool error) rather than hanging or
      // taking the process down.
      const err = await driver.callExpectingError("navigate", { url: "https://1.1.1.1/" });
      assert.match(err, /ECONNREFUSED|connect/i, "the error should say the browser backend is unreachable");
      // ...and it is counted, by tool and outcome.
      const metricsText = await (await fetch(`${base}/metrics`)).text();
      assert.match(metricsText, /^mcp_tool_calls_total\{status="error",tool="navigate"\} 1$/m);
      assert.match(metricsText, /^mcp_tool_duration_seconds_count\{tool="navigate"\} 1$/m);
      // Schema validation: a zero timeout (Playwright's "wait forever") is rejected.
      const invalid = await driver.callExpectingError("click", { selector: "#x", timeoutMs: 0 }).catch(String);
      assert.match(invalid, /timeoutMs|too small|>=\s*1|invalid/i);
    } finally {
      await driver.close();
    }
  });

  await t.test("a JSON-RPC batch is charged per message against the rate limit", async () => {
    // 700 messages in one HTTP request: charged as 700 hits (default
    // RATE_LIMIT_MAX=600), so it is refused before dispatch instead of
    // doing 100× the budgeted work per charged request.
    const batch = Array.from({ length: 700 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list" }));
    const res = await post(batch);
    assert.equal(res.status, 429);
    assert.match((await res.json()).error.message, /rate limit exceeded/);
  });

  await t.test("a one-element JSON-RPC batch [initialize] is routed as initialize", async () => {
    const res = await post([INIT]);
    assert.equal(res.status, 200);
    const id = res.headers.get("mcp-session-id") as string;
    assert.ok(id, "the batched initialize created a session");
    await res.body?.cancel();
    const del = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { "x-api-key": API_KEY, "mcp-session-id": id },
    });
    assert.equal(del.status, 200);
  });

  await t.test("the JSON parser is scoped to POST /mcp: an unfinished body elsewhere is never buffered", async () => {
    // A slow-dripped body to /junk: with a global parser the 404 could
    // only arrive after the whole body landed; scoped, it routes (and
    // 404s) on headers alone while the body is still open.
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("{"));
      },
    });
    try {
      const res = await Promise.race([
        fetch(`${base}/junk`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": API_KEY },
          body: stream,
          signal: controller.signal,
          duplex: "half",
        } as unknown as RequestInit),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("timed out waiting for the /junk 404")), 3000)
        ),
      ]);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: "not found" });
    } finally {
      controller.abort();
    }
  });

  await t.test("concurrent /mcp POST bound: global cap binds across IPs, per-IP cap binds within one", async () => {
    // Hold POSTs open with bodies that never arrive: the bound counts
    // them on headers alone (it runs before express.json), so the cap is
    // observable without any tool running. 8 from 127.0.0.1 plus 8 from
    // 127.0.0.2 reaches the GLOBAL 16 with neither IP over its own 8:
    // the 17th (from a third IP, per-IP count 0) can only be refused by
    // the global term — dropping it would pass a one-IP test undetected.
    // Held with node:http + an explicit localAddress: a fetch() to
    // 127.0.0.2 still SOURCES from 127.0.0.1, so only a pinned source
    // address makes the server see distinct client IPs.
    const heldReqs: ReturnType<typeof httpRequest>[] = [];
    const hold = (ip: string): void => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        localAddress: ip,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-api-key": API_KEY,
          "transfer-encoding": "chunked",
        },
      });
      req.on("error", () => {});
      heldReqs.push(req);
      // One chunk flushes the headers; the body then never completes,
      // holding the request in flight before body parsing can finish.
      req.write("{");
      req.flushHeaders();
    };
    try {
      for (let i = 0; i < 8; i++) hold("127.0.0.1");
      for (let i = 0; i < 8; i++) hold("127.0.0.2");
      const deadline = Date.now() + 10000;
      while (concurrentMcpPostsInFlight() < 16 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(concurrentMcpPostsInFlight(), 16, "all sixteen held POSTs are counted");
      const seventeenth = await new Promise<{ status: number; retryAfter: string | undefined; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port,
              path: "/mcp",
              method: "POST",
              localAddress: "127.0.0.3",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "x-api-key": API_KEY,
              },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk: string) => (body += chunk));
              res.on("end", () =>
                resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"], body })
              );
            }
          );
          req.on("error", reject);
          req.end(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }));
        }
      );
      assert.equal(seventeenth.status, 429, "the global cap refuses a fresh IP's POST");
      assert.equal(seventeenth.retryAfter, "1");
      assert.deepEqual(JSON.parse(seventeenth.body), { error: "too many concurrent requests" });
      for (const req of heldReqs) req.destroy();
      const drainDeadline = Date.now() + 10000;
      while (concurrentMcpPostsInFlight() > 0 && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(concurrentMcpPostsInFlight(), 0, "slots are released when the held requests close");
      const after = await post({ jsonrpc: "2.0", id: 100, method: "tools/list" });
      assert.equal(after.status, 400, "a normal POST is accepted (400: no session) once slots free up");
      await after.body?.cancel().catch(() => {});
    } finally {
      // Always release the held requests, even on assertion failure, or
      // their open sockets stall the whole file's teardown.
      for (const req of heldReqs) req.destroy();
    }
  });

  await t.test("idle sessions are reaped after SESSION_TTL_MS, and get a 404 afterwards", async () => {
    for (const record of transports.values()) await record.transport.close().catch(() => {});
    const init = await post(INIT);
    const id = init.headers.get("mcp-session-id") as string;
    await init.body?.cancel();
    const call = () => post({ jsonrpc: "2.0", id: 5, method: "tools/list" }, { "mcp-session-id": id });

    sweepIdle(Date.now() + 60_000); // well inside the 30 minute default TTL
    const alive = await call();
    assert.equal(alive.status, 200);
    await alive.body?.cancel();

    // A real open SSE stream protects its session however long it has
    // been idle: trackRequest counts it in flight for as long as the
    // stream lives (deleting that wiring would reap a live stream here).
    const sseAbort = new AbortController();
    const sse = await fetch(`${base}/mcp`, {
      headers: {
        accept: "text/event-stream",
        "x-api-key": API_KEY,
        "mcp-session-id": id,
      },
      signal: sseAbort.signal,
    });
    assert.equal(sse.status, 200);
    sweepIdle(Date.now() + 24 * 3600_000);
    assert.ok(transports.has(id), "a session with an open SSE stream must not be reaped");
    sseAbort.abort();
    await sse.body?.cancel().catch(() => {});
    // The close decrements inFlight asynchronously; sweep until reaped.
    const reapDeadline = Date.now() + 5000;
    while (transports.has(id) && Date.now() < reapDeadline) {
      sweepIdle(Date.now() + 24 * 3600_000);
      if (!transports.has(id)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(!transports.has(id), "the session is reaped once its stream closes");
    assert.equal((await call()).status, 404);
  });

  await t.test("DELETE ends a session; MAX_SESSIONS caps concurrent ones with a 503", async () => {
    for (const record of transports.values()) await record.transport.close().catch(() => {});
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const res = await post(INIT);
      assert.equal(res.status, 200);
      ids.push(res.headers.get("mcp-session-id") as string);
      await res.body?.cancel();
    }
    const over = await post(INIT);
    assert.equal(over.status, 503);
    assert.match((await over.json()).error.message, /capacity/);

    const del = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { "x-api-key": API_KEY, "mcp-session-id": ids[0] },
    });
    assert.equal(del.status, 200);
    const after = await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-session-id": ids[0] });
    assert.equal(after.status, 404);
    const freed = await post(INIT);
    assert.equal(freed.status, 200, "the freed slot should be usable again");
    await freed.body?.cancel();
  });
});
