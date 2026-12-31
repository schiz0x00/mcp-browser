// The session-log summarizer and store (src/session-log.ts): secret
// values never recorded, default-deny fields, URL redaction, bounded
// store queries. Pure — no browser involved.
import test from "node:test";
import assert from "node:assert/strict";
import { SessionLogStore, summarizableTools, summarizeToolArgs } from "./session-log";

const SECRET = "s3cr3t-value-that-must-not-be-recorded";

test("summarizeToolArgs: secret-bearing values are never recorded, only stand-ins", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["set_cookies", { cookies: [{ name: "sid", value: SECRET, domain: "a.example" }] }],
    ["set_storage", { kind: "local", entries: { token: SECRET }, remove: ["old"] }],
    ["type", { ref: "e1", text: SECRET, clear: true }],
    ["fill", { ref: "e1", value: SECRET }],
    [
      "fill_form",
      {
        fields: [
          { ref: "e1", value: SECRET },
          { ref: "e2", value: true },
        ],
        submitRef: "e9",
      },
    ],
    ["evaluate", { script: `fetch("https://a.example/?t=${SECRET}")` }],
    ["load_state", { state: JSON.stringify({ cookies: [{ value: SECRET }] }) }],
    ["replay_request", { id: 3, url: "https://a.example/api", body: SECRET, headers: { Authorization: SECRET } }],
    ["add_request_rule", { urlPattern: "**/api", action: "mock", body: SECRET, headers: { "x-token": SECRET } }],
    ["set_dialog_handler", { action: "accept", promptText: SECRET }],
    ["upload", { ref: "e1", files: [{ name: "a.txt", contentBase64: SECRET, mimeType: "text/plain" }] }],
    ["save_profile", { name: "main" }],
    ["load_profile", { name: "main" }],
    ["select_option", { ref: "e1", values: [SECRET] }],
    ["press_key", { key: SECRET }],
    ["wait_for_text", { text: SECRET, timeoutMs: 1000 }],
    ["emulate", { userAgent: SECRET, geolocation: { latitude: 51.5074, longitude: -0.1278 } }],
    // Raw (pre-validation) args reaching the log via run_steps: nested
    // credential spellings inside an allowed object must not be copied.
    ["emulate", { viewport: { width: 800, password: SECRET, token: SECRET, apiKey: SECRET } }],
  ];
  for (const [tool, args] of cases) {
    const summary = summarizeToolArgs(tool, args);
    const serialized = JSON.stringify(summary);
    assert.ok(!serialized.includes(SECRET), `${tool} leaked its secret into ${serialized}`);
  }

  assert.deepEqual(summarizeToolArgs("evaluate", { script: "12345" }), { scriptLength: 5 });
  assert.deepEqual(summarizeToolArgs("load_state", { state: "{}" }), { stateLength: 2 });
  assert.deepEqual(summarizeToolArgs("type", { ref: "e1", text: "hello", clear: true }), {
    ref: "e1",
    textLength: 5,
    clear: true,
  });
  assert.deepEqual(summarizeToolArgs("fill", { ref: "e2", value: "v" }), { ref: "e2", valueLength: 1 });
  assert.deepEqual(summarizeToolArgs("fill_form", { fields: [{ ref: "e1", value: "x" }], submitRef: "e9" }), {
    fieldCount: 1,
    refs: ["e1"],
    submitRef: "e9",
  });
  assert.deepEqual(summarizeToolArgs("set_cookies", { cookies: [{ name: "sid", value: "v", domain: "d" }] }), {
    count: 1,
    names: ["sid"],
  });
  assert.deepEqual(summarizeToolArgs("set_storage", { kind: "local", entries: { token: "v" }, remove: ["old"] }), {
    kind: "local",
    entryKeys: ["token"],
    remove: ["old"],
  });
  const replay = summarizeToolArgs("replay_request", {
    id: 3,
    url: "https://a.example/api",
    headers: { Authorization: "Bearer x" },
  });
  assert.deepEqual(replay.headerNames, ["Authorization"], "header names recorded, values are not");
  assert.ok(!("headers" in replay));
  const mock = summarizeToolArgs("add_request_rule", { urlPattern: "**/api", action: "mock", body: "hello" });
  assert.deepEqual(mock, { urlPattern: "**/api", action: "mock", bodyLength: 5 });
  assert.ok(!("body" in mock));
  // The rule's non-secret fields are recorded, with credential assignments
  // in the pattern scrubbed like any URL fragment.
  assert.deepEqual(
    summarizeToolArgs("add_request_rule", {
      urlPattern: "**/api?token=abc123",
      action: "mock",
      status: 201,
      contentType: "application/json",
      removeHeaders: ["x-debug"],
      headers: { Authorization: SECRET },
    }),
    {
      urlPattern: "**/api?token=[REDACTED]",
      action: "mock",
      status: 201,
      contentType: "application/json",
      removeHeaders: ["x-debug"],
      headerNames: ["Authorization"],
    }
  );
  // press_key / wait_for_text / emulate record lengths and presence only.
  assert.deepEqual(summarizeToolArgs("press_key", { key: "Enter" }), { keyLength: 5 });
  assert.deepEqual(summarizeToolArgs("wait_for_text", { text: "482913", timeoutMs: 500 }), {
    textLength: 6,
    timeoutMs: 500,
  });
  assert.deepEqual(
    summarizeToolArgs("emulate", { userAgent: "hello-agent", geolocation: { latitude: 1, longitude: 2 } }),
    { userAgentLength: 11, geolocationPresent: true }
  );
  assert.deepEqual(summarizeToolArgs("save_profile", { name: "main" }), { name: "main" });
});

test("summarizeToolArgs: default-deny, URL redaction, 100-char truncation, run_steps shape", () => {
  // Unknown tool: nothing recorded, whatever was passed.
  assert.deepEqual(summarizeToolArgs("brand_new_tool", { url: "https://a.example" }), {});
  // Unlisted fields on a known tool are dropped.
  assert.deepEqual(summarizeToolArgs("navigate", { url: "https://a.example/", waitUntil: "load", evil: SECRET }), {
    url: "https://a.example/",
    waitUntil: "load",
  });
  // URLs pass through redactUrl (credential query values blanked).
  const nav = summarizeToolArgs("navigate", { url: "https://a.example/?token=abc123&page=2" });
  assert.ok(!JSON.stringify(nav).includes("abc123"), JSON.stringify(nav));
  // The non-credential parameter survives intact beside the blanked one.
  assert.equal(nav.url, "https://a.example/?token=%5BREDACTED%5D&page=2");
  // Long strings truncate to 100 chars.
  const click = summarizeToolArgs("click", { selector: "x".repeat(500) });
  assert.equal(String(click.selector).length, 100);
  // run_steps records step tool names only — step arguments live in their
  // own entries, not duplicated (raw) inside the outer call.
  const steps = summarizeToolArgs("run_steps", {
    stopOnError: false,
    steps: [
      { tool: "type", arguments: { text: SECRET } },
      { tool: "extract_text", arguments: {} },
    ],
  });
  assert.deepEqual(steps, { stepCount: 2, tools: ["type", "extract_text"], stopOnError: false });
  assert.ok(!JSON.stringify(steps).includes(SECRET));
  // Non-object args summarize to nothing.
  assert.deepEqual(summarizeToolArgs("navigate", null), {});
  assert.deepEqual(summarizeToolArgs("navigate", "https://a.example"), {});
});

test("summarizeToolArgs: urlContains-style fragments lose credential values, like URLs", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["wait_for_response", { urlContains: "?token=abc123" }],
    ["wait_for_response", { urlContains: "access_token=abc123" }],
    ["get_traffic", { urlContains: "https://a.example/?sig=abc123&page=1" }],
    ["export_har", { urlContains: "#access_token=abc123" }],
    ["wait_for_response", { urlContains: "?next=/cb?a=1;token=abc123" }],
    ["crawl", { url: "https://a.example/", include: ["?token=abc123"] }],
  ];
  for (const [tool, args] of cases) {
    const summary = summarizeToolArgs(tool, args);
    assert.ok(!JSON.stringify(summary).includes("abc123"), `${tool} leaked into ${JSON.stringify(summary)}`);
  }
  // Non-credential fragments pass through (bounded).
  assert.equal(
    summarizeToolArgs("wait_for_response", { urlContains: "/api/items?page=2" }).urlContains,
    "/api/items?page=2"
  );
  // A nested credential after `?` inside a preceding benign value is its
  // own assignment, not part of that value.
  const nested = summarizeToolArgs("get_traffic", { urlContains: "next=/cb?token=NESTEDSECRET" });
  assert.ok(!JSON.stringify(nested).includes("NESTEDSECRET"), JSON.stringify(nested));
  assert.ok(String(nested.urlContains).includes("[REDACTED]"), JSON.stringify(nested));
  // A benign assignment whose VALUE is a credential assignment (`=` rides
  // in the value charset) and the percent-encoded spelling of the same
  // shape must both lose the credential.
  for (const frag of ["next=token=abc123", "next=%3Ftoken%3Dabc123"]) {
    const summary = summarizeToolArgs("get_traffic", { urlContains: frag });
    assert.ok(!JSON.stringify(summary).includes("abc123"), `${frag} leaked into ${JSON.stringify(summary)}`);
    assert.ok(String(summary.urlContains).includes("[REDACTED]"), JSON.stringify(summary));
  }
});

test("summarizeToolArgs get_websocket_messages: its four arguments, with credentials redacted", () => {
  const args = { tabId: "ab12cd34", urlContains: "/live?page=2", since: 7, limit: 20 };
  assert.deepEqual(summarizeToolArgs("get_websocket_messages", args), args);
  const summary = summarizeToolArgs("get_websocket_messages", { urlContains: "wss://a.example/?token=abc123" });
  assert.ok(!JSON.stringify(summary).includes("abc123"), JSON.stringify(summary));
  assert.ok(String(summary.urlContains).includes("[REDACTED]"), JSON.stringify(summary));
});

test("summarizableTools: every special-handler tool is listed, not only allowlisted ones", () => {
  const tools = summarizableTools();
  for (const special of [
    "evaluate",
    "type",
    "fill",
    "fill_form",
    "set_cookies",
    "set_storage",
    "load_state",
    "add_request_rule",
    "replay_request",
    "select_option",
    "press_key",
    "wait_for_text",
    "emulate",
    "set_dialog_handler",
    "upload",
    "run_steps",
  ]) {
    assert.ok(tools.includes(special), `${special} missing from summarizableTools()`);
    // And each one's summary really is the special stand-in shape.
    assert.ok(typeof summarizeToolArgs(special, {}) === "object");
  }
  assert.equal(new Set(tools).size, tools.length, "no duplicate names");
  // Leak-only checks are not enough for the secret-bearing tools: pin the
  // exact stand-in shapes so a dropped special-handler case (degrading to
  // the default `{}`) fails here instead of passing vacuously.
  assert.deepEqual(
    summarizeToolArgs("upload", {
      ref: "e1",
      files: [{ name: "a.txt", contentBase64: "SECRETVALUE", mimeType: "text/plain" }],
    }),
    { ref: "e1", files: [{ name: "a.txt", mimeType: "text/plain" }] }
  );
  assert.deepEqual(summarizeToolArgs("load_profile", { name: "main" }), { name: "main" });
});

test("SessionLogStore: bounded, monotonic ids, since/tool/failedOnly/limit queries, error cap", () => {
  const store = new SessionLogStore(3);
  for (let i = 0; i < 5; i++) {
    store.record({ tool: "navigate", ok: i !== 3, durationMs: i, args: { url: `https://a.example/${i}` } });
  }
  // Cap 3: only ids 3,4,5 remain, newest last.
  assert.deepEqual(
    store.query({}).map((e) => e.id),
    [3, 4, 5]
  );
  assert.deepEqual(
    store.query({ since: 3 }).map((e) => e.id),
    [4, 5]
  );
  assert.deepEqual(
    store.query({ failedOnly: true }).map((e) => e.id),
    [4],
    "i=3 (id 4) is the one failure"
  );
  assert.deepEqual(store.query({ tool: "click" }), []);
  assert.deepEqual(
    store.query({ limit: 2 }).map((e) => e.id),
    [4, 5],
    "limit keeps the most recent matches"
  );

  const long = "e".repeat(1000);
  const entry = store.record({ tool: "click", ok: false, durationMs: 1.6, error: `failed ${long}`, args: {} });
  assert.equal(entry.durationMs, 2, "durations round to whole ms");
  assert.ok((entry.error ?? "").length <= 300, "errors cap at 300 chars");
  assert.match(entry.error ?? "", /failed eeee/);
  assert.equal(store.query({}).length, 3, "the cap still holds after another record");
});

test("SessionLogStore.record: error credentials are redacted before storage, oversize args summaries are replaced", () => {
  const store = new SessionLogStore(10);
  store.record({
    tool: "navigate",
    ok: false,
    durationMs: 1,
    error: "net::ERR failed at https://a.example/cb?access_token=SECRETTOKEN&page=1",
    args: {},
  });
  const [failed] = store.query({ failedOnly: true });
  assert.ok(failed, "the failed entry is stored");
  assert.ok(!(failed.error ?? "").includes("SECRETTOKEN"), failed.error);
  assert.match(failed.error ?? "", /access_token=%5BREDACTED%5D|access_token=\[REDACTED\]/);

  // A bare credential fragment in error text (no scheme URL for
  // redactUrlsInText to match) is scrubbed too.
  store.record({ tool: "get_traffic", ok: false, durationMs: 1, error: "bad pattern next=token=BARESECRET", args: {} });
  const bare = store.query({ failedOnly: true }).at(-1);
  assert.ok(bare, "the bare-fragment failure is stored");
  assert.ok(!(bare.error ?? "").includes("BARESECRET"), bare.error);

  // A summary that composes past the serialized cap (raw nested args)
  // is replaced wholesale, bounding retained heap per entry.
  store.record({
    tool: "wait_for_response",
    ok: false,
    durationMs: 1,
    args: { blob: "x".repeat(50000) },
  });
  const entries = store.query({ tool: "wait_for_response" });
  assert.equal(entries[0].args.truncatedSummary, true);
  assert.ok(JSON.stringify(entries[0].args).length < 8192);
});

test("summarizeToolArgs select_option: ref + count only, never the values", () => {
  assert.deepEqual(summarizeToolArgs("select_option", { ref: "e7", values: ["a", SECRET], timeoutMs: 100 }), {
    ref: "e7",
    valueCount: 2,
    timeoutMs: 100,
  });
});
