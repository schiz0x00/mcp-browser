// The stdio transport, as a client would use it: spawn the built CLI, speak
// newline-delimited JSON-RPC over its stdin/stdout, then close stdin and
// expect a clean exit. Also covers a bare ws:// CDP_URL (which stock Chrome
// rejects) falling back to HTTP discovery.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { launchChromium, startFixture, FIXTURE_MARKER } from "./harness";
import { scrubConfigEnv } from "../test-env";

test("mcp-browser e2e: stdio transport", async (t) => {
  const chromium = await launchChromium();
  // Cleanup registered BEFORE the fixture starts: a startFixture failure
  // must not orphan the browser process it just launched.
  const fixtureHolder: { fixture: Awaited<ReturnType<typeof startFixture>> | undefined } = { fixture: undefined };
  t.after(async () => {
    await fixtureHolder.fixture?.close().catch(() => {});
    await chromium.close().catch(() => {});
  });
  fixtureHolder.fixture = await startFixture();
  const fixture = fixtureHolder.fixture;
  assert.ok(fixture);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CDP_URL: `ws://127.0.0.1:${chromium.cdpPort}`,
    ALLOW_PRIVATE_IPS: "true",
    LOG_LEVEL: "info",
  };
  // Not inherited from the shell; in particular no API_KEY — stdio needs none.
  scrubConfigEnv(env);
  env.CDP_URL = `ws://127.0.0.1:${chromium.cdpPort}`;
  env.ALLOW_PRIVATE_IPS = "true";
  env.LOG_LEVEL = "info";
  const child = spawn(process.execPath, [join(__dirname, "..", "cli.js"), "--stdio"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => void child.kill("SIGKILL"));
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

  // Every stdout line must be a JSON-RPC message — a stray log line there
  // corrupts the protocol. Offending lines are COLLECTED here and
  // asserted on in the test body: asserting/parsing inside the readline
  // callback would throw uncaught and crash the process instead of
  // failing the test with the offending line as context.
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  const offendingLines: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: { id?: number; jsonrpc?: string };
    try {
      message = JSON.parse(line) as { id?: number; jsonrpc?: string };
    } catch {
      offendingLines.push(line);
      return;
    }
    if (message.jsonrpc !== "2.0") {
      offendingLines.push(line);
      return;
    }
    if (message.id !== undefined) pending.get(message.id)?.(message);
  });
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<{ result?: Record<string, unknown>; error?: unknown }>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no response to ${method}; stderr:\n${stderr}`)), 30000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const init = await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "stdio-e2e", version: "0" },
  });
  assert.equal((init.result?.serverInfo as { name: string }).name, "mcp-browser");
  assert.deepEqual(offendingLines, [], `non-JSON-RPC lines on stdout: ${offendingLines.join(" | ")}`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const nav = await request("tools/call", { name: "navigate", arguments: { url: fixture.url } });
  assert.notEqual(nav.result?.isError, true, JSON.stringify(nav));
  const html = await request("tools/call", { name: "get_html", arguments: {} });
  const content = html.result?.content as { text: string }[];
  assert.ok(content[0].text.includes(FIXTURE_MARKER));

  assert.deepEqual(offendingLines, [], `non-JSON-RPC lines on stdout: ${offendingLines.join(" | ")}`);
  child.stdin.end();
  const code = await Promise.race([exited, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 8000))]);
  assert.equal(code, 0, `expected a clean exit after stdin closed, got ${String(code)}; stderr:\n${stderr}`);
  assert.match(stderr, /"msg":"mcp-browser stdio transport ready"/, "logs belong on stderr");
});

test("mcp-browser e2e: stdio client going away during an in-flight call still exits cleanly", async (t) => {
  const chromium = await launchChromium();
  const fixtureHolder: { fixture: Awaited<ReturnType<typeof startFixture>> | undefined } = { fixture: undefined };
  t.after(async () => {
    await fixtureHolder.fixture?.close().catch(() => {});
    await chromium.close().catch(() => {});
  });
  fixtureHolder.fixture = await startFixture();
  const fixture = fixtureHolder.fixture;
  assert.ok(fixture);

  const env: NodeJS.ProcessEnv = { ...process.env, LOG_LEVEL: "info" };
  scrubConfigEnv(env);
  env.CDP_URL = `ws://127.0.0.1:${chromium.cdpPort}`;
  env.ALLOW_PRIVATE_IPS = "true";
  env.LOG_LEVEL = "info";
  const child = spawn(process.execPath, [join(__dirname, "..", "cli.js"), "--stdio"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => void child.kill("SIGKILL"));
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const message = JSON.parse(line) as { id?: number };
      if (message.id !== undefined) pending.get(message.id)?.(message as Record<string, unknown>);
    } catch {
      /* not JSON-RPC: the exit assertion below is what matters here */
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 10000);
      timer.unref();
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "stdio-e2e", version: "0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const nav = await request("tools/call", { name: "navigate", arguments: { url: fixture.url } });
  assert.notEqual((nav.result as { isError?: boolean } | undefined)?.isError, true, JSON.stringify(nav));

  // A 60s wait that can never succeed, in flight when the client vanishes.
  const waiting = request("tools/call", {
    name: "wait_for_text",
    arguments: { text: "never appears", timeoutMs: 60000 },
  }).catch(() => {
    /* the response never arrives: the process is gone */
  });
  // Synchronize on dispatch order instead of sleeping: stdin messages
  // dispatch in order, so once this pipelined tools/list answers, the
  // wait_for_text ahead of it has been dispatched (is in flight).
  const listed = await request("tools/list", {});
  assert.ok(Array.isArray((listed.result as { tools?: unknown[] } | undefined)?.tools), JSON.stringify(listed));
  child.stdin.end();
  const code = await Promise.race([exited, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 8000))]);
  assert.equal(code, 0, `expected a clean exit after stdin closed mid-call, got ${String(code)}; stderr:\n${stderr}`);
  await waiting;
});
