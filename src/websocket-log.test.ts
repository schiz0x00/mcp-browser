// The WebSocket log behind get_websocket_messages: its limits, resets,
// open/closed bookkeeping and result shaping. No browser needed.
import { scrubConfigEnv } from "./test-env";
scrubConfigEnv();
process.env.API_KEY = "websocket-log-test-dummy-key-0000000000";
process.env.LOG_LEVEL = "silent";

import test from "node:test";
import assert from "node:assert/strict";
import { truncateText } from "./browser";
import {
  MAX_WEBSOCKET_CONNECTIONS,
  MAX_WEBSOCKET_MESSAGES,
  MAX_WEBSOCKET_TEXT_BYTES,
  shapeWebSocketResult,
  WebSocketLog,
} from "./websocket-log";

const newLog = () => new WebSocketLog(truncateText, 4096);
const texts = (log: WebSocketLog) => log.read().messages.map((m) => m.text);

test("WebSocketLog: records both directions, with counts and sizes", () => {
  const log = newLog();
  const id = log.open("ws://a.example/live");
  log.message(id, "sent", "héllo");
  log.message(id, "received", "world");
  const { connections, messages } = log.read();
  assert.equal(connections.length, 1);
  assert.equal(connections[0]?.state, "open");
  assert.equal(connections[0]?.url, "ws://a.example/live");
  assert.equal(connections[0]?.sentCount, 1);
  assert.equal(connections[0]?.receivedCount, 1);
  assert.deepEqual(
    messages.map((m) => [m.id, m.connectionId, m.direction, m.type, m.text, m.sizeBytes, m.truncated]),
    [
      [1, id, "sent", "text", "héllo", 6, undefined],
      [2, id, "received", "text", "world", 5, undefined],
    ]
  );
});

test("WebSocketLog: a binary message keeps its size only", () => {
  const log = newLog();
  const id = log.open("ws://a.example/");
  log.message(id, "received", Buffer.alloc(100_000, 7));
  const [message] = log.read().messages;
  assert.equal(message?.type, "binary");
  assert.equal(message?.sizeBytes, 100_000);
  assert.ok(message && !("text" in message));
});

test("WebSocketLog: long text, URLs and errors are cut without splitting a character", () => {
  const log = newLog();
  const id = log.open(`ws://a.example/?q=${"é".repeat(10_000)}`);
  const payload = "€".repeat(10_000);
  log.message(id, "sent", payload);
  log.error(id, "x".repeat(10_000));
  const { connections, messages } = log.read();
  const [message] = messages;
  assert.equal(message?.truncated, true);
  assert.equal(message?.sizeBytes, 30_000);
  assert.ok(Buffer.byteLength(message?.text ?? "") <= MAX_WEBSOCKET_TEXT_BYTES);
  assert.ok(!message?.text?.includes("\uFFFD"));
  assert.ok(Buffer.byteLength(connections[0]?.url ?? "") <= 4096);
  assert.ok(!connections[0]?.url.includes("\uFFFD"));
  assert.ok(Buffer.byteLength(connections[0]?.error ?? "") <= 1024);
});

test("WebSocketLog: keeps the newest messages across all connections", () => {
  const log = newLog();
  const a = log.open("ws://a.example/");
  const b = log.open("ws://b.example/");
  for (let i = 0; i < MAX_WEBSOCKET_MESSAGES + 10; i++) log.message(i % 2 ? a : b, "sent", String(i));
  const { connections, messages } = log.read();
  assert.equal(messages.length, MAX_WEBSOCKET_MESSAGES);
  assert.equal(messages[0]?.text, "10");
  // Counts include the dropped ones.
  assert.equal((connections[0]?.sentCount ?? 0) + (connections[1]?.sentCount ?? 0), MAX_WEBSOCKET_MESSAGES + 10);
});

test("WebSocketLog: a full log drops the oldest closed connection, else the oldest", () => {
  const log = newLog();
  const ids = Array.from({ length: MAX_WEBSOCKET_CONNECTIONS }, (_, i) => log.open(`ws://a.example/${i}`));
  const [first, second, third] = ids as [number, number, number];
  log.message(first, "sent", "first");
  log.message(third, "sent", "third");
  log.close(third);

  log.open("ws://a.example/extra");
  let kept = log.read().connections.map((c) => c.id);
  assert.equal(kept.length, MAX_WEBSOCKET_CONNECTIONS);
  assert.ok(!kept.includes(third));
  assert.ok(kept.includes(first));
  assert.deepEqual(texts(log), ["first"]);

  log.open("ws://a.example/another");
  kept = log.read().connections.map((c) => c.id);
  assert.ok(!kept.includes(first));
  assert.ok(kept.includes(second));
  assert.deepEqual(texts(log), []);

  // Later events of a dropped connection are ignored.
  log.message(first, "received", "late");
  log.error(first, "late");
  log.close(first);
  assert.deepEqual(texts(log), []);
  assert.equal(log.read().connections.length, MAX_WEBSOCKET_CONNECTIONS);
});

test("WebSocketLog: reset keeps open connections, and ids keep increasing", () => {
  const log = newLog();
  const open = log.open("ws://a.example/open");
  const closed = log.open("ws://a.example/closed");
  log.message(open, "sent", "one");
  log.message(closed, "sent", "two");
  log.close(closed);
  log.reset();

  let state = log.read();
  assert.deepEqual(state.messages, []);
  assert.deepEqual(
    state.connections.map((c) => [c.id, c.state, c.sentCount, c.receivedCount]),
    [[open, "open", 0, 0]]
  );

  log.message(closed, "received", "late");
  log.close(closed);
  log.message(open, "received", "three");
  assert.ok(log.open("ws://a.example/new") > closed);
  state = log.read();
  assert.deepEqual(
    state.messages.map((m) => [m.id, m.text]),
    [[3, "three"]]
  );
  assert.equal(state.connections.length, 2);
});

test("WebSocketLog: filters by connection URL and message id", () => {
  const log = newLog();
  const chat = log.open("ws://a.example/chat");
  const feed = log.open("ws://a.example/feed");
  log.message(chat, "sent", "c1");
  log.message(feed, "received", "f1");
  log.message(chat, "received", "c2");

  const filtered = log.read({ urlContains: "chat", since: 1 });
  assert.deepEqual(
    filtered.connections.map((c) => c.id),
    [chat]
  );
  assert.deepEqual(
    filtered.messages.map((m) => m.text),
    ["c2"]
  );
  // `since` leaves the connections alone.
  assert.equal(log.read({ since: 100 }).connections.length, 2);
  assert.deepEqual(log.read({ urlContains: "nothing" }), { connections: [], messages: [] });
});

test("WebSocketLog: only a navigation with a request closes open connections", () => {
  const log = newLog();
  const id = log.open("ws://a.example/");
  const state = () => log.read().connections[0]?.state;

  log.navigated(); // pushState, a fragment change
  assert.equal(state(), "open");

  const failed = {};
  log.navigationRequested(failed);
  log.navigationFailed(failed);
  log.navigated();
  assert.equal(state(), "open");

  // A superseded navigation failing does not cancel the newer one.
  const older = {};
  log.navigationRequested(older);
  log.navigationRequested({});
  log.navigationFailed(older);
  log.navigated();
  assert.equal(state(), "closed");
  assert.ok(log.read().connections[0]?.closedAt !== undefined);

  // The socket turns out to be alive after all.
  log.message(id, "received", "still here");
  assert.equal(state(), "open");
  assert.equal(log.read().connections[0]?.closedAt, undefined);
  assert.deepEqual(texts(log), ["still here"]);

  // The flag was used up: another same-document change does nothing.
  log.navigated();
  assert.equal(state(), "open");
});

test("WebSocketLog: a close event or a closed page is final", () => {
  const log = newLog();
  const closed = log.open("ws://a.example/closed");
  log.close(closed);
  log.message(closed, "received", "late");

  const inferred = log.open("ws://a.example/inferred");
  log.navigationRequested({});
  log.navigated();
  log.close(inferred);
  log.message(inferred, "received", "late");

  const pageGone = log.open("ws://a.example/page");
  log.navigationRequested({});
  log.navigated();
  const other = log.open("ws://a.example/other");
  log.closeAll();
  log.message(pageGone, "received", "late");
  log.message(other, "received", "late");

  const { connections, messages } = log.read();
  assert.deepEqual(messages, []);
  assert.ok(connections.every((c) => c.state === "closed" && c.closedAt !== undefined));
});

test("shapeWebSocketResult: limit keeps the newest messages, oldest first", () => {
  const log = newLog();
  const id = log.open("ws://a.example/");
  for (let i = 1; i <= 5; i++) log.message(id, "sent", `m${i}`);
  const { connections, messages } = log.read();

  const cut = shapeWebSocketResult(connections, messages, 2, 1_000_000);
  assert.deepEqual(
    cut.messages.map((m) => m.text),
    ["m4", "m5"]
  );
  assert.equal(cut.totalMessages, 5);
  assert.equal(cut.shownMessages, 2);
  assert.equal(cut.totalConnections, 1);
  assert.equal(cut.shownConnections, 1);
  assert.equal(cut.truncated, true);
  assert.equal(shapeWebSocketResult(connections, messages, 100, 1_000_000).truncated, false);
  assert.equal(shapeWebSocketResult([], [], 100, 1024).truncated, false);
});

test("shapeWebSocketResult: fits the byte budget, keeping the newest of both", () => {
  const log = newLog();
  const ids = Array.from({ length: MAX_WEBSOCKET_CONNECTIONS }, (_, i) =>
    log.open(`ws://a.example/${i}?${"u".repeat(4000)}`)
  );
  for (let i = 0; i < MAX_WEBSOCKET_MESSAGES; i++) {
    log.message(ids[i % ids.length] as number, "received", `${i}:${'"\n'.repeat(500)}`);
  }
  const { connections, messages } = log.read();
  for (const maxBytes of [1024, 10_000, 100_000]) {
    const result = shapeWebSocketResult(connections, messages, 500, maxBytes);
    const bytes = Buffer.byteLength(JSON.stringify(result, null, 2));
    assert.ok(bytes <= maxBytes, `${bytes} > ${maxBytes}`);
    assert.equal(result.truncated, true);
    assert.equal(result.totalConnections, connections.length);
    assert.equal(result.totalMessages, messages.length);
    assert.equal(result.shownConnections, result.connections.length);
    assert.equal(result.shownMessages, result.messages.length);
    const half = Buffer.byteLength(JSON.stringify(result.connections, null, 2));
    assert.ok(half <= maxBytes / 2 + 2, `connections took ${half} of ${maxBytes}`);
    if (maxBytes >= 10_000) {
      assert.equal(result.connections.at(-1)?.id, connections.at(-1)?.id);
      assert.equal(result.messages.at(-1)?.id, messages.at(-1)?.id);
    }
  }
});
