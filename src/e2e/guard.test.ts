// The request guard, end to end. The fixture lives on loopback, so the
// private-IP check has to be off (ALLOW_PRIVATE_IPS=true) — the guard is
// exercised through URL_ALLOWLIST instead, which runs through exactly the
// same interception points: `127.0.0.1` is allowed, and the same servers
// reached as `localhost` are not.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startHarness } from "./harness";
import { connect } from "./mcp-client";

/** Minimal WebSocket server: completes the handshake, sends one text frame. */
async function startWsServer(): Promise<{ port: number; server: Server }> {
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const payload = Buffer.from("hello");
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    // Anything the client sends back (its close frame) ends the connection.
    socket.on("data", () => socket.destroy());
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server };
}

/** A page that reports what happened to each thing it tried, as text. */
function probePage(wsPort: number, fixturePort: number): string {
  return `<!doctype html><html><body><pre id="out"></pre><script>
    const out = (line) => { document.getElementById("out").textContent += line + "\\n"; };
    const ws = (label, url) => new Promise((done) => {
      let state = "no-open";
      const sock = new WebSocket(url);
      sock.onopen = () => { state = "open"; };
      sock.onmessage = (e) => { out(label + ":message:" + e.data); sock.close(); };
      sock.onclose = () => { out(label + ":closed:" + state); done(); };
    });
    const get = (label, url) => fetch(url, { mode: "no-cors" }).then(() => out(label + ":ok"), () => out(label + ":failed"));
    (async () => {
      await ws("ws-allowed", "ws://127.0.0.1:${wsPort}/");
      await ws("ws-blocked", "ws://localhost:${wsPort}/");
      await get("fetch-allowed", "http://127.0.0.1:${fixturePort}/style.css");
      await get("fetch-blocked", "http://localhost:${fixturePort}/style.css");
      // Workers make their own requests; they must not be a way around.
      const worker = (label, target) => new Promise((done) => {
        const src = "fetch(" + JSON.stringify(target) + ", { mode: 'no-cors' }).then(() => postMessage('ok'), () => postMessage('failed'))";
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
        w.onmessage = (e) => { out(label + ":" + e.data); done(); };
        w.onerror = () => { out(label + ":error"); done(); };
      });
      await worker("worker-allowed", "http://127.0.0.1:${fixturePort}/style.css");
      await worker("worker-blocked", "http://localhost:${fixturePort}/style.css");
      await worker("worker-redirect", "http://127.0.0.1:${fixturePort}/redirect?to=" + encodeURIComponent("http://localhost:${fixturePort}/style.css"));
      await get("fetch-redirect", "http://127.0.0.1:${fixturePort}/redirect?to=" + encodeURIComponent("http://localhost:${fixturePort}/style.css"));
      // Blocked registration resolves without registering anything.
      await navigator.serviceWorker.register("/sw.js").catch(() => {});
      out("sw-registrations:" + (await navigator.serviceWorker.getRegistrations()).length);
      out("done");
    })();
  </script></body></html>`;
}

test("mcp-browser e2e: request guard", async (t) => {
  const harness = await startHarness({ env: { URL_ALLOWLIST: "127.0.0.1" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));
  const ws = await startWsServer();
  t.after(async () => {
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
  });
  const probe = createServer((req, res) => {
    if (req.url === "/sw.js") {
      res.setHeader("content-type", "text/javascript").end("");
      return;
    }
    if (req.url === "/count") {
      // One blocked fetch and one blocked redirect hop, on demand, so the
      // /metrics block counter can be attributed exactly.
      res
        .setHeader("content-type", "text/html")
        .end(
          `<!doctype html><html><body><pre id="out"></pre>` +
            `<button id="go" onclick="fetch('http://localhost:${harness.fixturePort}/style.css', { mode: 'no-cors' })` +
            `.then(() => { document.getElementById('out').textContent = 'ok'; })` +
            `.catch(() => { document.getElementById('out').textContent = 'failed'; })">Go</button>` +
            `<button id="go-redirect" onclick="fetch('http://127.0.0.1:${harness.fixturePort}/redirect?to=' + ` +
            `encodeURIComponent('http://localhost:${harness.fixturePort}/pic.png'), { mode: 'no-cors' })` +
            `.then(() => { document.getElementById('out').textContent = 'redirect-ok'; })` +
            `.catch(() => { document.getElementById('out').textContent = 'redirect-failed'; })">Redirect</button>` +
            `</body></html>`
        );
      return;
    }
    res.setHeader("content-type", "text/html").end(probePage(ws.port, harness.fixturePort));
  });
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });
  const probeUrl = `http://127.0.0.1:${(probe.address() as AddressInfo).port}/`;
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
    ws.server.close();
    probe.close();
  });

  const disallowed = `http://localhost:${harness.fixturePort}/`;

  await t.test("a disallowed URL is rejected before the browser is touched", async () => {
    const err = await driver.callExpectingError("navigate", { url: disallowed });
    assert.match(err, /URL_ALLOWLIST/);
    assert.match(await driver.callExpectingError("navigate", { url: "file:///etc/passwd" }), /scheme/i);
    assert.match(await driver.callExpectingError("new_tab", { url: disallowed }), /URL_ALLOWLIST/);
    const tabs = await driver.callJson<unknown[]>("list_tabs");
    assert.equal(tabs.length, 1, "a rejected new_tab must not leave a tab behind");
  });

  await t.test("a redirect from an allowed URL into a disallowed one is blocked mid-chain", async () => {
    const url = `${harness.fixtureUrl}redirect?to=${encodeURIComponent(disallowed)}`;
    const err = await driver.callExpectingError("navigate", { url });
    assert.match(err, /Navigation blocked: Host not permitted by URL_ALLOWLIST: localhost/);
  });

  await t.test("subresources, WebSockets and service workers go through the same guard", async () => {
    await driver.callTool("navigate", { url: probeUrl });
    await driver.callTool("wait_for_text", { text: "done", timeoutMs: 15000 });
    const text = (await driver.callTool("extract_text")).content[0]?.text ?? "";
    assert.match(text, /ws-allowed:message:hello/, text);
    assert.match(text, /ws-blocked:closed:no-open/, text);
    assert.ok(!text.includes("ws-blocked:message"), text);
    assert.match(text, /fetch-allowed:ok/, text);
    assert.match(text, /fetch-blocked:failed/, text);
    assert.match(text, /sw-registrations:0/, text);
    assert.match(text, /fetch-redirect:failed/, text);
    assert.match(text, /worker-allowed:ok/, text);
    assert.match(text, /worker-blocked:failed/, text);
    assert.match(text, /worker-redirect:failed/, text);

    const traffic = await driver.callJson<{ requests: { url: string; failure?: string }[] }>("get_traffic", {
      urlContains: "localhost",
    });
    assert.ok(traffic.requests.length >= 1, "the blocked request should still be visible in the traffic log");
    assert.ok(
      traffic.requests.every((r) => /BLOCKED_BY_CLIENT/.test(r.failure ?? "")),
      JSON.stringify(traffic.requests)
    );
  });

  await t.test("the redirect guard survives cross-site navigations and covers new tabs", async () => {
    // Give the tab a history of pages from more than one origin first.
    await driver.callTool("navigate", { url: probeUrl });
    const redirect = `${harness.fixtureUrl}redirect?to=${encodeURIComponent(disallowed)}`;
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    assert.match(await driver.callExpectingError("navigate", { url: redirect }), /Navigation blocked/);
    // ...and the tab is still usable afterwards.
    const ok = await driver.callJson<{ status: number }>("navigate", { url: harness.fixtureUrl });
    assert.equal(ok.status, 200);

    assert.match(await driver.callExpectingError("new_tab", { url: redirect }), /Navigation blocked/);
    assert.equal((await driver.callJson<unknown[]>("list_tabs")).length, 1, "the failed new_tab is cleaned up");
    const tab = await driver.callJson<{ tabId: string }>("new_tab", { url: harness.fixtureUrl });
    assert.match(await driver.callExpectingError("navigate", { url: redirect }), /Navigation blocked/);
    await driver.callTool("close_tab", { tabId: tab.tabId });
  });

  await t.test("blocks are counted in /metrics", async () => {
    const blocks = async () => {
      const body = await (await fetch(`${harness.appUrl}/metrics`)).text();
      return Number(/^mcp_ssrf_blocks_total (\d+)$/m.exec(body)?.[1] ?? 0);
    };
    const before = await blocks();
    await driver.callExpectingError("navigate", { url: disallowed });
    assert.equal(await blocks(), before + 1, "the navigate pre-check counts once");

    // A page-initiated blocked fetch is judged by BOTH guard layers but
    // counted once.
    await driver.callTool("navigate", { url: `${probeUrl}count`, waitUntil: "load" });
    const beforeFetch = await blocks();
    await driver.callTool("click", { selector: "#go" });
    await driver.callTool("wait_for_text", { text: "failed", timeoutMs: 10000 });
    assert.equal(await blocks(), beforeFetch + 1, "one blocked fetch, one count");

    // A redirect hop into a blocked host is seen only by the CDP layer,
    // which counts it (also once).
    const beforeRedirect = await blocks();
    await driver.callTool("click", { selector: "#go-redirect" });
    await driver.callTool("wait_for_text", { text: "redirect-failed", timeoutMs: 10000 });
    assert.equal(await blocks(), beforeRedirect + 1, "one blocked redirect hop, one count");
  });
});
