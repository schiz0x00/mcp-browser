// ALLOWED_HOSTS: the MCP transport's DNS-rebinding protection must reject a
// request whose Host header is not on the list. Its own file because the
// allowlist (which includes the port) is read from the environment once.
import { scrubConfigEnv } from "./test-env";
scrubConfigEnv();
process.env.API_KEY = "hosts-test-key-do-not-use-in-prod-00000000";
process.env.CDP_URL = "http://127.0.0.1:9";
process.env.LOG_LEVEL = "silent";

import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "hosts-test", version: "0" } },
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** POST an initialize with an explicit Host header (fetch won't let you). */
function initialize(port: number, host: string, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          host,
          ...(origin !== undefined ? { origin } : {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-api-key": process.env.API_KEY,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
        res.destroy();
      }
    );
    req.on("error", reject);
    req.end(INIT);
  });
}

test("ALLOWED_HOSTS rejects requests for any other Host; ALLOWED_ORIGINS gates Origin the same way", async (t) => {
  const port = await freePort();
  process.env.ALLOWED_HOSTS = `127.0.0.1:${port}`;
  process.env.ALLOWED_ORIGINS = "https://good.example";
  const { app, transports } = await import("./server.js");
  const server = app.listen(port, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    for (const record of transports.values()) await record.transport.close().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  assert.equal(await initialize(port, `127.0.0.1:${port}`), 200);
  assert.equal(await initialize(port, "evil.example"), 403);
  assert.equal(await initialize(port, `localhost:${port}`), 403);
  // Origin validation is wired the same way (dropping allowedOrigins from
  // the transport options would fail these): good origin passes, evil is
  // 403, and no Origin header (non-browser client) still passes.
  assert.equal(await initialize(port, `127.0.0.1:${port}`, "https://good.example"), 200);
  assert.equal(await initialize(port, `127.0.0.1:${port}`, "https://evil.example"), 403);
});
