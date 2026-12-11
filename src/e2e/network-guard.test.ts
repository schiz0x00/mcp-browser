// Request rules vs the SSRF guard, end to end. Same URL_ALLOWLIST harness
// setup as guard.test.ts: 127.0.0.1 is allowed, the same server reached as
// localhost is not. A counting probe server proves what did (not) reach
// the network: a modify rule matching a blocked host must NOT let the
// request through (it falls back to the guard handler, which aborts it),
// and a mock rule for an allowed URL must fulfill locally with zero
// requests on the fixture side.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startHarness } from "./harness";
import { connect, eventually } from "./mcp-client";

/** A counting fixture: serves the probe page at / and JSON at the two echo
 * paths, recording every hit per path on the server side. */
async function startCountingServer(): Promise<{
  port: number;
  hits: Map<string, number>;
  close: () => Promise<void>;
}> {
  const hits = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (path === "/blocked-echo" || path === "/allowed-echo") {
      res.setHeader("content-type", "application/json").end(JSON.stringify({ name: "real" }));
      return;
    }
    const port = (server.address() as AddressInfo).port;
    if (path === "/redirect-to-blocked") {
      // An ALLOWED url (127.0.0.1) that redirects to the blocked host
      // (localhost): only the CDP Fetch layer ever sees this hop.
      res.writeHead(302, { location: `http://localhost:${port}/blocked-echo` }).end();
      return;
    }
    res
      .setHeader("content-type", "text/html")
      .end(
        `<!doctype html><html><body>` +
          `<button id="go-blocked" onclick="fetch('http://localhost:${port}/blocked-echo')` +
          `.then(() => { document.getElementById('blocked').textContent = 'blocked:ok'; })` +
          `.catch(() => { document.getElementById('blocked').textContent = 'blocked:failed'; })">Blocked</button>` +
          `<button id="go-allowed" onclick="fetch('/allowed-echo')` +
          `.then((r) => r.json())` +
          `.then((d) => { document.getElementById('allowed').textContent = 'allowed:' + d.name; })` +
          `.catch(() => { document.getElementById('allowed').textContent = 'allowed:failed'; })">Allowed</button>` +
          `<button id="go-redirect" onclick="fetch('/redirect-to-blocked')` +
          `.then(() => { document.getElementById('redirect').textContent = 'redirect:ok'; })` +
          `.catch(() => { document.getElementById('redirect').textContent = 'redirect:failed'; })">Redirect</button>` +
          `<div id="blocked"></div><div id="allowed"></div><div id="redirect"></div>` +
          `</body></html>`
      );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    hits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("mcp-browser e2e: request rules compose with the SSRF guard", async (t) => {
  const harness = await startHarness({ env: { URL_ALLOWLIST: "127.0.0.1" } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  const counting = await startCountingServer();
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
    await counting.close();
  });
  const pageUrl = `http://127.0.0.1:${counting.port}/`;
  const hitsFor = (path: string) => counting.hits.get(path) ?? 0;

  await t.test("a modify rule matching a blocked host does not let the request through", async () => {
    await driver.callTool("navigate", { url: pageUrl, waitUntil: "load" });
    await driver.callJson("add_request_rule", {
      urlPattern: "**/blocked-echo",
      action: "modify",
      headers: { "x-rule-flag": "on" },
    });

    await driver.callTool("click", { selector: "#go-blocked" });
    await driver.callTool("wait_for_text", { text: "blocked:failed", timeoutMs: 10000 });
    assert.equal(hitsFor("/blocked-echo"), 0, "the blocked request must never reach the fixture server");

    const traffic = await eventually(async () => {
      const entries = (
        await driver.callJson<{ requests: { url: string; failure?: string }[] }>("get_traffic", {
          urlContains: "blocked-echo",
        })
      ).requests;
      return entries.some((e) => e.url.includes("localhost") && e.failure !== undefined) ? entries : undefined;
    }, "the blocked localhost request to appear as a failure");
    assert.ok(traffic.some((e) => /BLOCKED_BY_CLIENT|ERR_FAILED/.test(e.failure ?? "")));

    await driver.callTool("remove_request_rule", {});
  });

  await t.test("the guard wins over a mock rule: a blocked URL is not mocked and not fetched", async () => {
    await driver.callTool("navigate", { url: pageUrl, waitUntil: "load" });
    await driver.callJson("add_request_rule", {
      urlPattern: "**/blocked-echo",
      action: "mock",
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ name: "mocked" }),
    });
    await driver.callTool("click", { selector: "#go-blocked" });
    await driver.callTool("wait_for_text", { text: "blocked:failed", timeoutMs: 10000 });
    assert.equal(hitsFor("/blocked-echo"), 0, "the blocked-host request must not reach the fixture server");
    await driver.callTool("remove_request_rule", {});
  });

  await t.test("a mock rule for an allowed URL fulfills locally with no network request", async () => {
    await driver.callJson("add_request_rule", {
      urlPattern: "**/allowed-echo",
      action: "mock",
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ name: "mocked" }),
    });
    await driver.callTool("click", { selector: "#go-allowed" });
    await driver.callTool("wait_for_text", { text: "allowed:mocked", timeoutMs: 10000 });
    assert.equal(hitsFor("/allowed-echo"), 0, "the mocked request must not reach the fixture server");

    // Removing the mock proves the counter works: the real endpoint answers.
    assert.deepEqual(await driver.callJson("remove_request_rule", {}), { removed: 1 });
    await driver.callTool("click", { selector: "#go-allowed" });
    await eventually(
      async () =>
        ((await driver.callTool("extract_text")).content[0]?.text ?? "").includes("allowed:real") ? true : undefined,
      "the real allowed-echo body after removing the mock"
    );
    assert.equal(hitsFor("/allowed-echo"), 1);
    assert.equal(hitsFor("/blocked-echo"), 0, "the blocked host was never reached, still");
  });

  // The redirect-hop waiver regression: Playwright never routes redirect
  // hops, so a rule that matches the blocked target must not wave a
  // guard-blocked hop through to the network. Both a mock and a block
  // rule, for both a navigation and a fetch(), must make ZERO requests
  // to the blocked server.
  await t.test(
    "a mock rule matching the blocked target does not waive a guard-blocked redirect hop (navigation)",
    async () => {
      await driver.callJson("add_request_rule", {
        urlPattern: "**/blocked-echo",
        action: "mock",
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ name: "mocked" }),
      });
      const err = await driver.callExpectingError("navigate", {
        url: `http://127.0.0.1:${counting.port}/redirect-to-blocked`,
        waitUntil: "load",
      });
      assert.match(err, /block|ERR_FAILED|failed|redirect/i);
      // Give any (buggy) continued hop a moment to land, then prove from the
      // server side that nothing reached it.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(hitsFor("/blocked-echo"), 0, "the blocked redirect hop must never reach the fixture server");
      await driver.callTool("remove_request_rule", {});
    }
  );

  await t.test(
    "a block rule matching the blocked target does not waive a guard-blocked redirect hop (fetch)",
    async () => {
      await driver.callTool("navigate", { url: pageUrl, waitUntil: "load" });
      await driver.callJson("add_request_rule", { urlPattern: "**/blocked-echo", action: "block" });
      await driver.callTool("click", { selector: "#go-redirect" });
      await driver.callTool("wait_for_text", { text: "redirect:failed", timeoutMs: 10000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(hitsFor("/blocked-echo"), 0, "the blocked redirect hop must never reach the fixture server");
      await driver.callTool("remove_request_rule", {});
    }
  );

  await t.test(
    "a mock rule matching the blocked target does not waive a guard-blocked redirect hop (fetch)",
    async () => {
      await driver.callJson("add_request_rule", {
        urlPattern: "**/blocked-echo",
        action: "mock",
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ name: "mocked" }),
      });
      await driver.callTool("click", { selector: "#go-redirect" });
      await driver.callTool("wait_for_text", { text: "redirect:failed", timeoutMs: 10000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(hitsFor("/blocked-echo"), 0, "the blocked redirect hop must never reach the fixture server");
      await driver.callTool("remove_request_rule", {});
    }
  );
});
