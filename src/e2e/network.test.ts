// End-to-end coverage of the round-3 network and integration tools:
// request rules (block/mock/modify, hits, cap, invalid patterns), HAR
// export, per-tab network throttling, MCP prompts, Web storage tools, the
// load_state localStorage restore, and run_steps dispatching a new tool.
// ALLOW_COOKIES is on here (storage tools + load_state); ALLOW_EVALUATE
// stays off so the prompts test can see a prompt built without it. The
// URL_ALLOWLIST guard interplay lives in network-guard.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_API_BODY } from "./harness";
import { connect, eventually, type Driver } from "./mcp-client";

interface StoredRule {
  id: string;
  urlPattern: string;
  action: string;
  status?: number;
  contentType?: string;
  body?: string;
  hits: number;
}

interface TrafficShape {
  id: number;
  url: string;
  status?: number;
  failure?: string;
  timingMs?: number;
  responseHeaders?: Record<string, string>;
}

interface HarShape {
  log: {
    version: string;
    creator: { name: string; version: string };
    comment?: string;
    entries: {
      request: { url: string };
      response: { status: number; content: { size: number; mimeType: string; text?: string } };
      timings: Record<string, number>;
    }[];
  };
}

test("mcp-browser e2e: network tools, prompts and storage", async (t) => {
  const harness = await startHarness({ env: { ALLOW_COOKIES: "true" } });
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;
  const extractText = async () => (await driver.callTool("extract_text")).content[0]?.text ?? "";
  const rules = async () => driver.callJson<StoredRule[]>("list_request_rules");
  const traffic = async (needle: string) =>
    (await driver.callJson<{ requests: TrafficShape[] }>("get_traffic", { urlContains: needle })).requests;
  /** Poll the page until its text contains `needle` (async fetch outcomes). */
  const untilText = (needle: string) =>
    eventually(
      async () => {
        const text = await extractText();
        return text.includes(needle) ? text : undefined;
      },
      `page text to contain ${JSON.stringify(needle)}`
    );
  const removeAllRules = async () => {
    await driver.callTool("remove_request_rule", {});
  };

  // This harness is the cookies-on / evaluate-off quadrant (PROFILE_DIR
  // unset): cookie tools register, evaluate and profile tools do not.
  await t.test("gate listing: cookies on, evaluate off, no profiles without PROFILE_DIR", async () => {
    const names = await driver.listToolNames();
    for (const present of ["set_cookies", "get_cookies", "save_state", "load_state", "get_storage", "set_storage"]) {
      assert.ok(names.includes(present), `${present} should register with ALLOW_COOKIES=true`);
    }
    assert.ok(!names.includes("evaluate"), "evaluate must stay absent while ALLOW_EVALUATE is off");
    for (const profileTool of ["save_profile", "load_profile", "list_profiles", "delete_profile"]) {
      assert.ok(!names.includes(profileTool), `${profileTool} needs PROFILE_DIR as well`);
    }
    const steps = await driver.callJson<{ results: { tool: string; ok: boolean; error?: string }[] }>("run_steps", {
      steps: [{ tool: "evaluate", arguments: { script: "1" } }],
    });
    assert.equal(steps.results[0].ok, false);
    assert.match(steps.results[0].error ?? "", /Unknown tool/);
  });

  await t.test("block rules abort matching images and count hits; removal restores them", async () => {
    t.after(async () => {
      await removeAllRules().catch(() => {});
    });
    await driver.callTool("navigate", { url: url("images"), waitUntil: "load" });
    const added = await driver.callJson<StoredRule>("add_request_rule", {
      urlPattern: "**/pic.png",
      resourceTypes: ["image"],
      action: "block",
    });
    assert.equal(added.action, "block");
    assert.equal(added.hits, undefined);

    await driver.callTool("reload", {});
    const blocked = await eventually(async () => {
      const entry = (await traffic("/pic.png")).find((e) => e.failure !== undefined);
      return entry;
    }, "the blocked image request to fail in the traffic log");
    assert.match(blocked?.failure ?? "", /BLOCKED_BY_CLIENT|ERR_FAILED/);
    await eventually(async () => ((await rules()).find((r) => r.id === added.id)?.hits ?? 0) >= 1, "hits to count");

    assert.deepEqual(await driver.callJson("remove_request_rule", { id: added.id }), { removed: 1 });
    assert.deepEqual(await rules(), []);
    assert.match(await driver.callExpectingError("remove_request_rule", { id: added.id }), /Unknown request rule id/);
    await removeAllRules();
  });

  await t.test("mock rules fulfill locally, appear in traffic, and stop when removed", async () => {
    t.after(async () => {
      await removeAllRules().catch(() => {});
    });
    await driver.callTool("navigate", { url: url("api-action"), waitUntil: "load" });
    const mockedBody = JSON.stringify({ id: 99, name: "mocked-item", ok: true });
    const added = await driver.callJson<StoredRule>("add_request_rule", {
      urlPattern: "**/api/item",
      action: "mock",
      status: 200,
      contentType: "application/json",
      body: mockedBody,
      headers: { "x-mock": "yes" },
    });
    assert.equal(added.status, 200);
    assert.equal(added.contentType, "application/json");
    assert.equal(added.body, mockedBody);

    // The listing truncates bodies to 200 chars.
    const longBody = await driver.callJson<StoredRule>("add_request_rule", {
      urlPattern: "**/api/never-called",
      action: "mock",
      body: "z".repeat(500),
    });
    const listedLong = (await rules()).find((r) => r.id === longBody.id);
    assert.equal(Array.from(listedLong?.body ?? "").length, 200);
    await driver.callTool("remove_request_rule", { id: longBody.id });

    await driver.callTool("click", { selector: "#load" });
    await untilText("item:mocked-item");
    const entry = await eventually(
      async () => (await traffic("/api/item")).find((e) => e.status === 200),
      "the mocked /api/item traffic entry"
    );
    assert.equal(entry.status, 200);
    assert.equal(entry.responseHeaders?.["x-mock"], "yes", "the mock's custom header reached the response");
    await eventually(
      async () => ((await rules()).find((r) => r.id === added.id)?.hits ?? 0) >= 1,
      "mock hits to count"
    );

    await removeAllRules();
    await driver.callTool("click", { selector: "#load" });
    // The real fixture body is back (the button renders `item:` + name).
    await eventually(
      async () => ((await extractText()).includes(`item:${FIXTURE_API_BODY.name}`) ? true : undefined),
      "the real /api/item body after removing the mock"
    );
  });

  await t.test("regex patterns work, invalid patterns and forbidden headers are rejected", async () => {
    const regex = await driver.callJson<StoredRule>("add_request_rule", {
      urlPattern: "/pic\\.png$/",
      action: "block",
      resourceTypes: ["image"],
    });
    assert.equal(regex.action, "block");
    // Actually exercise it: reload the images page and observe the block.
    await driver.callTool("clear_traffic");
    await driver.callTool("navigate", { url: url("images"), waitUntil: "load" });
    await driver.callTool("reload");
    const blockedPic = await eventually(
      async () => (await traffic("/pic.png")).find((e) => e.failure !== undefined),
      "the regex-blocked image request to fail"
    );
    assert.match(blockedPic?.failure ?? "", /BLOCKED_BY_CLIENT|ERR_FAILED/);
    await eventually(
      async () => ((await rules()).find((r) => r.id === regex.id)?.hits ?? 0) >= 1,
      "the regex rule's hits to count"
    );
    await removeAllRules();

    assert.match(
      await driver.callExpectingError("add_request_rule", { urlPattern: "/[/", action: "block" }),
      /Invalid regex/
    );
    assert.match(
      await driver.callExpectingError("add_request_rule", { urlPattern: "**/{a,{b,c}}", action: "block" }),
      /Invalid glob/
    );
    assert.match(
      await driver.callExpectingError("add_request_rule", {
        urlPattern: "**/x",
        action: "modify",
        headers: { Host: "evil.example" },
      }),
      /Host/
    );
    assert.match(
      await driver.callExpectingError("add_request_rule", { urlPattern: "**/x", action: "block", body: "nope" }),
      /`body` applies only to mock rules, not "block"/
    );
    assert.match(
      await driver.callExpectingError("add_request_rule", {
        urlPattern: "**/x",
        action: "block",
        headers: { "x-a": "1" },
      }),
      /`headers` applies only to mock or modify rules, not "block"/
    );
    assert.match(
      await driver.callExpectingError("add_request_rule", { urlPattern: "**/x", action: "mock", status: 99 }),
      /99|100/
    );
    assert.deepEqual(await rules(), [], "rejected rules are not registered");
  });

  await t.test("modify rules set and remove request headers the echo endpoint reflects", async () => {
    await driver.callTool("navigate", { url: url("net-probe"), waitUntil: "load" });
    await driver.callTool("click", { selector: "#go" });
    await untilText("echo:null trace:present");

    await driver.callJson("add_request_rule", {
      urlPattern: "**/api/echo",
      action: "modify",
      headers: { "x-rule-flag": "on" },
      removeHeaders: ["x-rule-remove-me"],
    });
    await driver.callTool("click", { selector: "#go" });
    // "echo:null" is already gone from the page once the fetch re-renders.
    await untilText("echo:on trace:null");
    await removeAllRules();

    // Replacing a header the request already carries (under different
    // casing) replaces it — the echo must not see "present, replaced".
    await driver.callJson("add_request_rule", {
      urlPattern: "**/api/echo",
      action: "modify",
      headers: { "X-Rule-Remove-Me": "replaced" },
    });
    await driver.callTool("click", { selector: "#go" });
    await untilText("echo:null trace:replaced");
    await removeAllRules();
  });

  await t.test("the 50-rule cap holds and remove-all empties the registry", async () => {
    for (let i = 0; i < 50; i++) {
      await driver.callJson("add_request_rule", { urlPattern: `**/cap-${i}`, action: "block" });
    }
    assert.equal((await rules()).length, 50);
    assert.match(
      await driver.callExpectingError("add_request_rule", { urlPattern: "**/cap-overflow", action: "block" }),
      /maximum of 50/
    );
    assert.deepEqual(await driver.callJson("remove_request_rule", {}), { removed: 50 });
    assert.deepEqual(await rules(), []);
  });

  await t.test("export_har produces parseable HAR 1.2 with and without bodies", async () => {
    await driver.callTool("clear_traffic");
    await driver.callTool("navigate", { url: url("api-data"), waitUntil: "load" });
    // wait_for_response resolves only after the response listener has
    // recorded headers/MIME type, unlike a bare status sighting.
    await driver.callJson("wait_for_response", { urlContains: "/api/item", timeoutMs: 5000 });

    const plain = JSON.parse((await driver.callTool("export_har")).content[0]?.text ?? "{}") as HarShape;
    assert.equal(plain.log.version, "1.2");
    assert.equal(plain.log.creator.name, "mcp-browser");
    const apiEntry = plain.log.entries.find((e) => e.request.url.includes("/api/item"));
    assert.ok(apiEntry, JSON.stringify(plain.log.entries.map((e) => e.request.url)));
    assert.equal(apiEntry.response.status, 200);
    assert.deepEqual(apiEntry.timings, { blocked: -1, dns: -1, connect: -1, send: -1, wait: -1, receive: -1 });
    assert.ok(!("text" in apiEntry.response.content), "no bodies by default");

    const withBodies = JSON.parse(
      (await driver.callTool("export_har", { includeBodies: true, urlContains: "/api/item" })).content[0]?.text ?? "{}"
    ) as HarShape;
    assert.equal(withBodies.log.entries.length, 1);
    assert.match(withBodies.log.entries[0].response.content.mimeType, /application\/json/);
    assert.deepEqual(JSON.parse(withBodies.log.entries[0].response.content.text ?? "null"), FIXTURE_API_BODY);

    // A filter matching nothing still yields a valid, empty HAR.
    const empty = JSON.parse(
      (await driver.callTool("export_har", { urlContains: "/no-such-url" })).content[0]?.text ?? "{}"
    ) as HarShape;
    assert.equal(empty.log.entries.length, 0);
    assert.match(await driver.callExpectingError("export_har", { tabId: "deadbeef" }), /Unknown tabId/);
  });

  await t.test("set_network_conditions: offline fails fetches, none restores, latency delays measurably", async () => {
    t.after(async () => {
      await driver.callJson("set_network_conditions", { preset: "none" }).catch(() => {});
    });
    await driver.callTool("navigate", { url: url("net-probe"), waitUntil: "load" });
    await driver.callTool("click", { selector: "#go" });
    await untilText("echo:null");

    assert.match(
      await driver.callExpectingError("set_network_conditions", { preset: "4g", latencyMs: 100 }),
      /cannot be combined/
    );
    assert.match(await driver.callExpectingError("set_network_conditions", {}), /at least one/);

    const offline = await driver.callJson<Record<string, unknown>>("set_network_conditions", { preset: "offline" });
    assert.equal(offline.offline, true);
    await driver.callTool("click", { selector: "#go" });
    await untilText("fetch:failed");

    assert.deepEqual(await driver.callJson("set_network_conditions", { preset: "none" }), {
      offline: false,
      latencyMs: 0,
      downloadKbps: null,
      uploadKbps: null,
      cpuSlowdown: null,
    });
    await driver.callTool("click", { selector: "#go" });
    await untilText("echo:null");

    await driver.callTool("clear_traffic");
    assert.deepEqual(await driver.callJson("set_network_conditions", { latencyMs: 800 }), {
      offline: false,
      latencyMs: 800,
      downloadKbps: null,
      uploadKbps: null,
      cpuSlowdown: null,
    });
    await driver.callTool("click", { selector: "#go" });
    await untilText("echo:null");
    const timed = await eventually(async () => {
      const entry = (await traffic("/api/echo")).find((e) => e.timingMs !== undefined);
      return entry;
    }, "the throttled /api/echo entry to finish");
    assert.ok((timed?.timingMs ?? 0) >= 400, `800ms latency should show in timingMs, got ${timed?.timingMs}`);

    // CPU slowdown round-trips through the returned state, then clears.
    const cpu = await driver.callJson<{ cpuSlowdown: number | null }>("set_network_conditions", { cpuSlowdown: 2 });
    assert.equal(cpu.cpuSlowdown, 2);
    // An explicit cpuSlowdown applies on top of a `none` preset's cleared
    // defaults instead of being silently dropped.
    const noneCpu = await driver.callJson<{ cpuSlowdown: number | null; latencyMs: number }>("set_network_conditions", {
      preset: "none",
      cpuSlowdown: 4,
    });
    assert.equal(noneCpu.cpuSlowdown, 4);
    assert.equal(noneCpu.latencyMs, 0);
    await driver.callTool("set_network_conditions", { preset: "none" });
  });

  await t.test("get_storage/set_storage round-trip, cap values, and reject opaque origins", async () => {
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    const origin = new URL(harness.fixtureUrl).origin;

    assert.deepEqual(await driver.callJson("get_storage", { kind: "local" }), {
      origin,
      kind: "local",
      entries: {},
      total: 0,
      truncated: false,
    });
    assert.deepEqual(
      await driver.callJson("set_storage", { kind: "local", entries: { token: "abc123", pref: "dark" } }),
      { ok: true, origin, total: 2 }
    );
    assert.deepEqual(await driver.callJson("get_storage", { kind: "local" }), {
      origin,
      kind: "local",
      entries: { token: "abc123", pref: "dark" },
      total: 2,
      truncated: false,
    });
    assert.deepEqual(await driver.callJson("get_storage", { kind: "local", key: "token" }), {
      origin,
      kind: "local",
      entries: { token: "abc123" },
      total: 1,
      truncated: false,
    });

    // Session storage is its own store.
    await driver.callJson("set_storage", { kind: "session", entries: { tab: "1" } });
    assert.deepEqual(
      (await driver.callJson<{ entries: Record<string, string> }>("get_storage", { kind: "session" })).entries,
      {
        tab: "1",
      }
    );

    // Values are capped at 4096 chars on the way out.
    await driver.callJson("set_storage", { kind: "local", entries: { big: "x".repeat(5000) } });
    const big = await driver.callJson<{ entries: Record<string, string>; total: number }>("get_storage", {
      kind: "local",
      key: "big",
    });
    assert.equal(big.entries.big.length, 4096);

    // Remove one key, then clear the store.
    assert.deepEqual(await driver.callJson("set_storage", { kind: "local", remove: ["pref"] }), {
      ok: true,
      origin,
      total: 2, // token + big
    });
    assert.deepEqual(await driver.callJson("set_storage", { kind: "local", clear: true }), {
      ok: true,
      origin,
      total: 0,
    });
    assert.deepEqual((await driver.callJson<{ entries: unknown }>("get_storage", { kind: "local" })).entries, {});

    // A "__proto__" storage key is data, in bulk reads and single-key reads
    // (the fixture page sets it itself; a JSON object argument cannot carry
    // such a key through schema parsing).
    await driver.callTool("navigate", { url: url("storage-proto"), waitUntil: "load" });
    const protoBulk = await driver.callJson<{ entries: Record<string, string>; total: number; truncated: boolean }>(
      "get_storage",
      { kind: "local" }
    );
    assert.equal(Object.hasOwn(protoBulk.entries, "__proto__"), true, JSON.stringify(protoBulk));
    assert.equal(protoBulk.entries["__proto__"], "proto-value");
    assert.deepEqual({ total: protoBulk.total, truncated: protoBulk.truncated }, { total: 1, truncated: false });
    const protoSingle = await driver.callJson<{ entries: Record<string, string> }>("get_storage", {
      kind: "local",
      key: "__proto__",
    });
    assert.equal(protoSingle.entries["__proto__"], "proto-value");
    await driver.callJson("set_storage", { kind: "local", clear: true });

    // >50 keys in one call is rejected before anything is written.
    assert.match(
      await driver.callExpectingError("set_storage", {
        kind: "local",
        entries: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, "v"])),
      }),
      /max 50/
    );

    // An opaque origin (a fresh about:blank tab) has no storage to speak of.
    const blank = await driver.callJson<{ tabId: string }>("new_tab");
    assert.match(await driver.callExpectingError("get_storage", { kind: "local" }), /opaque origin/);
    assert.match(
      await driver.callExpectingError("set_storage", { kind: "local", entries: { a: "b" } }),
      /opaque origin/
    );
    await driver.callTool("close_tab", { tabId: blank.tabId });
  });

  await t.test("load_state restores localStorage captured by save_state into a fresh session", async () => {
    await driver.callTool("set_cookies", {
      cookies: [{ name: "pref", value: "dark", domain: "127.0.0.1", httpOnly: true, sameSite: "Lax" }],
    });
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    await driver.callJson("set_storage", { kind: "local", entries: { sessionToken: "restore-me" } });
    const state = (await driver.callTool("save_state")).content[0]?.text ?? "";

    const other = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
    try {
      await other.callTool("navigate", { url: url(""), waitUntil: "load" });
      assert.deepEqual((await other.callJson<{ entries: unknown }>("get_storage", { kind: "local" })).entries, {});
      const loaded = await other.callJson<{
        ok: boolean;
        cookies: number;
        origins: number;
        localStorageEntries: number;
      }>("load_state", { state });
      assert.equal(loaded.ok, true);
      assert.ok(loaded.cookies >= 1, JSON.stringify(loaded));
      assert.ok(loaded.origins >= 1, JSON.stringify(loaded));
      assert.ok(loaded.localStorageEntries >= 1, JSON.stringify(loaded));
      const restored = await other.callJson<{ entries: Record<string, string> }>("get_storage", {
        kind: "local",
        key: "sessionToken",
      });
      assert.deepEqual(restored.entries, { sessionToken: "restore-me" });
      const cookies = await other.callJson<{ name: string; value: string }[]>("get_cookies");
      assert.equal(cookies.find((c) => c.name === "pref")?.value, "dark");
    } finally {
      await other.close();
    }

    assert.match(
      await driver.callExpectingError("load_state", {
        state: JSON.stringify({ cookies: [], origins: [{ origin: "file:///etc", localStorage: [] }] }),
      }),
      /not an http\(s\) origin/
    );
  });

  await t.test("prompts list and render, naming only registered tools", async () => {
    const prompts = await driver.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), [
      "analyze-site-traffic",
      "audit-site",
      "crawl-site",
      "debug-page-errors",
      "extract-page-content",
      "fill-and-submit-form",
    ]);
    const fill = prompts.find((p) => p.name === "fill-and-submit-form");
    assert.deepEqual(
      (fill?.arguments ?? []).map((a) => a.name),
      ["url", "goal"]
    );

    const analyze = await driver.getPrompt("analyze-site-traffic", { url: url("") });
    const analyzeText = analyze.messages[0]?.content.text ?? "";
    assert.match(analyzeText, /analyze_traffic/);
    assert.match(analyzeText, /untrusted/);
    // ALLOW_EVALUATE is off in this harness: the prompt must not name it.
    assert.ok(!analyzeText.includes("evaluate"), analyzeText);

    const extract = await driver.getPrompt("extract-page-content", { url: url(""), format: "text" });
    assert.match(extract.messages[0]?.content.text ?? "", /extract_text/);
    const extractDefault = await driver.getPrompt("extract-page-content", { url: url("") });
    assert.match(extractDefault.messages[0]?.content.text ?? "", /extract_markdown/);

    const fillPrompt = await driver.getPrompt("fill-and-submit-form", {
      url: url("form-fill"),
      goal: "Sign up as Ada",
    });
    assert.match(fillPrompt.messages[0]?.content.text ?? "", /fill_form/);
    assert.match(fillPrompt.messages[0]?.content.text ?? "", /Sign up as Ada/);

    const debug = await driver.getPrompt("debug-page-errors", { url: url("") });
    assert.match(debug.messages[0]?.content.text ?? "", /console_log/);

    await assert.rejects(() => driver.getPrompt("analyze-site-traffic", { url: "not a url" }));
    await assert.rejects(() => driver.getPrompt("no-such-prompt", {}));
  });

  await t.test("run_steps dispatches the new tools through the registry", async () => {
    const result = await driver.callJson<{
      completed: number;
      failed: number;
      results: { tool: string; ok: boolean; result?: unknown; error?: string }[];
    }>("run_steps", {
      steps: [
        { tool: "clear_traffic", arguments: {} },
        { tool: "navigate", arguments: { url: url("api-data"), waitUntil: "load" } },
        { tool: "wait_for_response", arguments: { urlContains: "/api/item" } },
        { tool: "export_har", arguments: { includeBodies: true, urlContains: "/api/item" } },
        { tool: "list_request_rules", arguments: {} },
        { tool: "set_network_conditions", arguments: { preset: "none" } },
      ],
    });
    assert.equal(result.completed, 6);
    assert.equal(result.failed, 0);
    const har = result.results[3].result as HarShape;
    assert.equal(har.log.version, "1.2");
    assert.deepEqual(JSON.parse(har.log.entries[0].response.content.text ?? "null"), FIXTURE_API_BODY);
    assert.deepEqual(result.results[4].result, []);
    assert.deepEqual(result.results[5].result, {
      offline: false,
      latencyMs: 0,
      downloadKbps: null,
      uploadKbps: null,
      cpuSlowdown: null,
    });
  });

  await t.test("get_response_body fails fast for an event-stream response", async () => {
    await driver.callTool("navigate", { url: url("sse"), waitUntil: "load" });
    const entry = await eventually(async () => {
      const found = (await traffic("/sse-stream")).find((r) => r.status === 200);
      return found;
    }, "the event-stream response entry");
    const startedAt = Date.now();
    const err = await driver.callExpectingError("get_response_body", { id: entry.id });
    assert.match(err, /event-stream.*no complete body|no complete body/, err);
    assert.ok(
      Date.now() - startedAt < 10000,
      "fails immediately instead of waiting out NAV_TIMEOUT_MS for a body that can never complete"
    );
  });
});
