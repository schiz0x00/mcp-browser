// get_websocket_messages end to end. Run once with the guard routing page
// WebSockets (websocket.test.ts) and once with native ones
// (websocket-unrouted.test.ts). Capture should match, except for binary
// messages the page sends over a routed socket.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness";
import { connect, eventually } from "./mcp-client";
import { startWsServer } from "./websocket-server";
import type { WebSocketResult } from "../websocket-log";

export async function websocketSuite(t: TestContext, env: Record<string, string>, routed: boolean) {
  const harness = await startHarness({ env: { ALLOW_EVALUATE: "true", ...env } });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));
  const ws = await startWsServer();
  t.after(() => ws.close());

  const url = `ws://127.0.0.1:${ws.port}/`;
  const page = `${harness.fixtureUrl}blank`;
  const evaluate = (script: string) => driver.callTool("evaluate", { script });
  /** Open a socket as window[name]; resolves once it is open or refused. */
  const open = (name: string, target: string) =>
    evaluate(
      `new Promise((done) => { const s = new WebSocket(${JSON.stringify(target)}); window.${name} = s; ` +
        `s.onopen = () => done("open"); s.onclose = () => done("closed"); })`
    );
  const read = (args: Record<string, unknown> = {}) => driver.callJson<WebSocketResult>("get_websocket_messages", args);
  const until = (what: string, check: (r: WebSocketResult) => boolean, args: Record<string, unknown> = {}) =>
    eventually(async () => {
      const result = await read(args);
      return check(result) && result;
    }, what);
  const texts = (r: WebSocketResult, direction: string) =>
    r.messages.filter((m) => m.direction === direction).map((m) => m.text);

  await driver.callTool("navigate", { url: page });

  await t.test("a tab without sockets returns empty lists, and an unknown tabId is an error", async () => {
    const result = await read();
    assert.deepEqual([result.connections, result.messages, result.truncated], [[], [], false]);
    assert.match(await driver.callExpectingError("get_websocket_messages", { tabId: "nope" }), /Unknown tabId/);
  });

  await t.test("sent and received text is listed", async () => {
    await open("sock", `${url}live`);
    await evaluate(`window.sock.send("ping-text")`);
    const result = await until("the echo", (r) => texts(r, "received").includes("ping-text"));
    assert.deepEqual(texts(result, "sent"), ["ping-text"]);
    assert.deepEqual(texts(result, "received"), ["hello", "ping-text"]);
    const [connection] = result.connections;
    assert.equal(connection?.url, `${url}live`);
    assert.equal(connection?.state, "open");
    assert.equal(connection?.sentCount, 1);
    assert.equal(connection?.receivedCount, 2);
  });

  if (routed) {
    await t.test("a socket the guard refuses is not listed", async () => {
      await open("refused", `ws://localhost:${ws.port}/refused`);
      const result = await read();
      assert.ok(!result.connections.some((c) => c.url.includes("localhost")), JSON.stringify(result.connections));
    });
  }

  await t.test("binary messages show only their size, long text is truncated", async () => {
    const since = (await read()).messages.at(-1)?.id ?? 0;
    await evaluate(`window.sock.send(new Uint8Array([1, 2, 3, 4, 5])); window.sock.send("x".repeat(10000))`);
    const of = (r: WebSocketResult, direction: string, type: string) =>
      r.messages.filter((m) => m.direction === direction && m.type === type);
    // A routed socket resends the page's bytes as a Blob, and Chromium is not
    // expected to report a sent Blob: only native sockets must list it.
    const binaryDirections = routed ? ["received"] : ["sent", "received"];
    const result = await until(
      "both echoes",
      (r) =>
        of(r, "sent", "text").length === 1 &&
        of(r, "received", "text").length === 1 &&
        binaryDirections.every((direction) => of(r, direction, "binary").length === 1),
      { since }
    );
    for (const direction of binaryDirections) {
      assert.deepEqual(
        of(result, direction, "binary").map((m) => [m.sizeBytes, m.text]),
        [[5, undefined]]
      );
    }
    const long = result.messages.filter((m) => m.type === "text");
    assert.equal(long.length, 2);
    for (const message of long) {
      assert.equal(message.truncated, true);
      assert.equal(message.sizeBytes, 10000);
      assert.ok(Buffer.byteLength(message.text ?? "") <= 4096);
    }
  });

  await t.test("clear_traffic empties the messages and keeps the open socket", async () => {
    await driver.callTool("clear_traffic");
    const cleared = await read();
    assert.deepEqual(cleared.messages, []);
    assert.equal(cleared.connections.length, 1);
    assert.equal(cleared.connections[0]?.sentCount, 0);
    await evaluate(`window.sock.send("after-clear")`);
    await until("the echo", (r) => texts(r, "received").includes("after-clear"));
  });

  await t.test("tabs keep separate logs", async () => {
    const first = (await read()).connections.map((c) => c.url);
    const { tabId } = await driver.callJson<{ tabId: string }>("new_tab", { url: page });
    await open("other", `${url}second-tab`);
    const second = await until("the greeting", (r) => r.messages.length > 0, { tabId });
    assert.deepEqual(
      second.connections.map((c) => c.url),
      [`${url}second-tab`]
    );
    await driver.callTool("close_tab", { tabId });
    assert.deepEqual(
      (await read()).connections.map((c) => c.url),
      first
    );
  });

  await t.test("pushState leaves a socket open, closing it shows closed", async () => {
    await evaluate(`history.pushState({}, "", "/blank?pushed"); window.sock.send("after-push")`);
    const pushed = await until("the echo", (r) => texts(r, "received").includes("after-push"));
    assert.equal(pushed.connections[0]?.state, "open");
    await evaluate(`window.sock.close()`);
    const closed = await until("the close", (r) => r.connections[0]?.state === "closed");
    assert.ok(closed.connections[0]?.closedAt !== undefined);
  });

  await t.test("navigating away shows the socket closed", async () => {
    await open("leaving", `${url}leaving`);
    await until("the socket", (r) => r.connections.some((c) => c.url.endsWith("leaving") && c.state === "open"));
    await driver.callTool("navigate", { url: page });
    await until("the close", (r) => r.connections.every((c) => c.state === "closed"));
  });
}
