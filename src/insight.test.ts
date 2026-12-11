// Unit tests for the round-4 insight module (src/insight.ts): API
// discovery, request export/replay shaping, the page audit, performance
// shaping/ratings, and snapshot diffing. Pure — no browser, no config.
import test from "node:test";
import assert from "node:assert/strict";
import {
  auditPage,
  bodyShapeForPostData,
  clsFromShifts,
  buildReplayHeaders,
  diffSnapshotTexts,
  discoverApiFromTraffic,
  extractGraphqlOperations,
  formatRequestExport,
  isThirdPartyHost,
  maskSnapshotRefs,
  mergeBodyShapes,
  parseSetCookieHeader,
  rateMetric,
  registrableSuffix,
  shapePerformanceMetrics,
  shellQuote,
  splitSetCookieHeader,
  templatePathname,
  type AuditDomForm,
  type AuditTrafficLike,
  type DiscoverTrafficLike,
  type PageAudit,
} from "./insight";

function entry(overrides: Partial<DiscoverTrafficLike> & { url: string }): DiscoverTrafficLike {
  return {
    id: 1,
    method: "GET",
    resourceType: "fetch",
    mimeType: "application/json",
    ...overrides,
  };
}

// --- path templating --------------------------------------------------------

test("templatePathname: numeric, uuid, token and date segments collapse; words survive", () => {
  const cases: [string, string][] = [
    ["/users/17", "/users/{id}"],
    ["/users/42/posts/9", "/users/{id}/posts/{id}"],
    ["/users/550e8400-e29b-41d4-a716-446655440000/posts", "/users/{uuid}/posts"],
    ["/a/2026-01-02/b", "/a/{date}/b"],
    ["/a/2026-01/b", "/a/{date}/b"],
    ["/a/20260102/b", "/a/{date}/b"],
    ["/a/2026/01/02/b", "/a/{date}/b"],
    ["/a/deadbeefcafebabe1234/b", "/a/{token}/b"],
    ["/v1/items/12345678901234567890", "/v1/items/{id}"],
    ["/files/report-2026", "/files/report-2026"],
    // Dotted opaque segments: JWT-shaped and `<id>.<secret>` collapse.
    ["/sessions/550e8400e29b41d4a716446655440000.9f8e7d6c5b4a39281706f5e4d3c2b1a0", "/sessions/{token}"],
    [
      "/auth/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      "/auth/{token}",
    ],
    ["/files/report.pdf", "/files/report.pdf"],
    ["/files/archive.tar.gz", "/files/archive.tar.gz"],
    ["/search/abcdefghijklmnopqrstuvwx", "/search/abcdefghijklmnopqrstuvwx"],
    ["/authentication/session", "/authentication/session"],
    ["/", "/"],
    ["/api/users", "/api/users"],
  ];
  for (const [input, expected] of cases) assert.equal(templatePathname(input), expected, input);
});

// --- body shapes --------------------------------------------------------------

test("bodyShapeForPostData: JSON types only, depth-capped, form field names only", () => {
  const shape = bodyShapeForPostData(
    JSON.stringify({ username: "ada-secret", age: 36, flags: [1, 2], profile: { active: true }, gone: null }),
    "application/json"
  );
  assert.deepEqual(shape, {
    type: "object",
    fields: {
      age: { type: "number" },
      flags: { type: "array", items: { type: "number" } },
      gone: { type: "null" },
      profile: { type: "object", fields: { active: { type: "boolean" } } },
      username: { type: "string" },
    },
  });
  assert.ok(!JSON.stringify(shape).includes("ada-secret"), "values never enter the sketch");

  const deep = bodyShapeForPostData('{"a":{"b":{"c":{"d":{"e":{"f":1}}}}}}', "application/json");
  const deepText = JSON.stringify(deep);
  assert.ok(!deepText.includes('"e"') && !deepText.includes('"f"'), `depth cap trims deep keys: ${deepText}`);

  assert.deepEqual(bodyShapeForPostData("b=2&a=1&b=3", "application/x-www-form-urlencoded"), {
    type: "form",
    fields: ["a", "b"],
  });
  assert.equal(bodyShapeForPostData("plain text", "text/plain"), undefined);
  assert.equal(bodyShapeForPostData("{broken", "application/json"), undefined);
  assert.deepEqual(bodyShapeForPostData('[{"x":1},{"x":"two","y":true}]', "application/json"), {
    type: "array",
    items: {
      type: "object",
      fields: {
        x: { type: "union", of: [{ type: "number" }, { type: "string" }] },
        y: { type: "boolean" },
      },
    },
  });
});

test("body shapes: Object.prototype key names are fields, not inherited members", () => {
  const ctor = bodyShapeForPostData('{"constructor":"x"}', "application/json");
  assert.deepEqual(ctor, { type: "object", fields: { constructor: { type: "string" } } });
  const proto = bodyShapeForPostData('{"__proto__":123}', "application/json");
  assert.ok(proto?.fields && Object.hasOwn(proto.fields, "__proto__"), JSON.stringify(proto));
  assert.deepEqual((proto?.fields as Record<string, unknown>)["__proto__"], { type: "number" });
  assert.ok(JSON.stringify(proto).includes('"__proto__"'), "the field survives serialization");
  // Merging two object shapes keeps a constructor/toString field from
  // either side instead of merging it with the inherited member.
  const merged = mergeBodyShapes(
    bodyShapeForPostData('{"toString":"x"}', "application/json") as NonNullable<
      ReturnType<typeof bodyShapeForPostData>
    >,
    bodyShapeForPostData('{"toString":"y","extra":true}', "application/json") as NonNullable<
      ReturnType<typeof bodyShapeForPostData>
    >
  );
  assert.deepEqual(merged, {
    type: "object",
    fields: { extra: { type: "boolean" }, toString: { type: "string" } },
  });
});

test("discoverApiFromTraffic: form fields draw from the same 50-key budget as object keys", () => {
  const object: Record<string, string> = {};
  for (let i = 0; i < 50; i++) object[`k${String(i).padStart(2, "0")}`] = "x";
  const form = Array.from({ length: 50 }, (_, i) => `f${String(i).padStart(2, "0")}=x`).join("&");
  const result = discoverApiFromTraffic(
    [
      entry({
        id: 1,
        method: "POST",
        url: "https://a.example/x",
        requestHeaders: { "content-type": "application/json" },
        postData: JSON.stringify(object),
      }),
      entry({
        id: 2,
        method: "POST",
        url: "https://a.example/x",
        requestHeaders: { "content-type": "application/x-www-form-urlencoded" },
        postData: form,
      }),
    ],
    {}
  );
  const shape = result.endpoints[0].requestBodyShape;
  assert.equal(shape?.type, "union");
  const totalKeys = (shape?.of ?? []).reduce(
    (sum, member) =>
      sum + (Array.isArray(member.fields) ? member.fields.length : Object.keys(member.fields ?? {}).length),
    0
  );
  assert.ok(totalKeys <= 50, `union members hold ${totalKeys} keys in total, budget is 50`);
});

test("discoverApiFromTraffic: endpoints differing only past char 100 are NOT merged by truncation", () => {
  const long = `/${"a-".repeat(60)}`;
  const result = discoverApiFromTraffic(
    [entry({ id: 1, url: `https://a.example${long}edit` }), entry({ id: 2, url: `https://a.example${long}delete` })],
    {}
  );
  assert.equal(result.totalEndpoints, 2, JSON.stringify(result.endpoints.map((e) => e.pathTemplate)));
  assert.ok(
    result.endpoints.every((e) => e.pathTemplate.length === 100),
    "rendered templates stay capped"
  );
});

// --- GraphQL extraction ---------------------------------------------------------

test("extractGraphqlOperations: envelope operationName, query text, raw body and GET params", () => {
  const fromEnvelope = extractGraphqlOperations(
    entry({
      url: "https://api.example/graphql",
      method: "POST",
      postData: JSON.stringify({
        operationName: "GetViewer",
        query: "query GetViewer { viewer { id } }",
        variables: {},
      }),
    })
  );
  assert.deepEqual(fromEnvelope, ["GetViewer"]);

  const fromQueryOnly = extractGraphqlOperations(
    entry({
      url: "https://api.example/graphql",
      method: "POST",
      postData: JSON.stringify({ query: "mutation UpdateName { updateName { ok } }" }),
    })
  );
  assert.deepEqual(fromQueryOnly, ["UpdateName"]);

  const raw = extractGraphqlOperations(
    entry({ url: "https://api.example/graphql", method: "POST", postData: "subscription OnEvent { event { id } }" })
  );
  assert.deepEqual(raw, ["OnEvent"]);

  const getParams = new URLSearchParams({ operationName: "FromParam", query: "query FromQuery { x }" });
  const fromGet = extractGraphqlOperations(entry({ url: `https://api.example/graphql?${getParams}` }));
  assert.deepEqual(fromGet, ["FromParam", "FromQuery"]);

  assert.deepEqual(extractGraphqlOperations(entry({ url: "https://api.example/users/1" })), []);

  // A batched request (JSON array of envelopes) yields each operation.
  const batched = extractGraphqlOperations(
    entry({
      url: "https://api.example/graphql",
      method: "POST",
      postData: JSON.stringify([
        { operationName: "A", query: "query A { x }" },
        { operationName: "B", query: "mutation B { y }" },
        { query: "subscription C { z }" },
      ]),
    })
  );
  assert.deepEqual(batched, ["A", "B", "C"]);
});

// --- discover_api -----------------------------------------------------------------

test("discoverApiFromTraffic: grouping, templating, redaction, sorting, limits and filters", () => {
  const entries: DiscoverTrafficLike[] = [
    entry({ id: 1, url: "https://api.example/users/1", timingMs: 10, sizeBytes: 100 }),
    entry({ id: 2, url: "https://api.example/users/2", timingMs: 30, sizeBytes: 300 }),
    entry({
      id: 3,
      url: "https://api.example/users/550e8400-e29b-41d4-a716-446655440000/posts?page=1&token=secret-value&api_key=abc123",
    }),
    entry({
      id: 4,
      method: "POST",
      url: "https://api.example/login",
      requestHeaders: { "content-type": "application/json" },
      postData: JSON.stringify({ username: "ada-secret-user", password: "hunter2-secret" }),
      status: 200,
    }),
    entry({
      id: 5,
      method: "POST",
      url: "https://api.example/graphql",
      requestHeaders: { "content-type": "application/json" },
      postData: JSON.stringify({ operationName: "GetViewer", query: "query GetViewer { viewer { id } }" }),
    }),
    // Static noise the default filter must exclude.
    entry({ id: 6, url: "https://api.example/logo.png", resourceType: "image", mimeType: "image/png" }),
    entry({ id: 7, url: "https://api.example/app.js", resourceType: "script", mimeType: "text/javascript" }),
    // A document whose response is JSON counts as API-like by the response rule.
    entry({ id: 8, url: "https://api.example/feed", resourceType: "document", mimeType: "application/json" }),
  ];
  const result = discoverApiFromTraffic(entries, {});
  assert.deepEqual(result.origins, ["https://api.example"]);
  assert.equal(result.totalEndpoints, 5);
  assert.equal(result.truncated, false);
  // Sorted by calls desc: the users endpoint (2) leads.
  assert.equal(result.endpoints[0].pathTemplate, "/users/{id}");
  assert.equal(result.endpoints[0].calls, 2);
  assert.equal(result.endpoints[0].avgTimingMs, 20);
  assert.equal(result.endpoints[0].totalBytes, 400);
  assert.deepEqual(result.endpoints[0].exampleIds, [1, 2]);

  const posts = result.endpoints.find((e) => e.pathTemplate === "/users/{uuid}/posts");
  assert.ok(posts, JSON.stringify(result.endpoints));
  assert.deepEqual(posts.queryParams, [
    { name: "api_key", exampleCount: 1, sample: "[REDACTED]" },
    { name: "page", exampleCount: 1, sample: "1" },
    { name: "token", exampleCount: 1, sample: "[REDACTED]" },
  ]);

  const login = result.endpoints.find((e) => e.pathTemplate === "/login");
  assert.ok(login);
  assert.deepEqual(login.requestBodyShape, {
    type: "object",
    fields: { password: { type: "string" }, username: { type: "string" } },
  });
  assert.equal(login.avgTimingMs, null, "no timing recorded for this group");

  const graphql = result.endpoints.find((e) => e.pathTemplate === "/graphql");
  assert.deepEqual(graphql?.graphqlOperations, ["GetViewer"]);

  const serialized = JSON.stringify(result);
  for (const leaked of ["ada-secret-user", "hunter2-secret", "secret-value", "abc123"]) {
    assert.ok(!serialized.includes(leaked), `discover output leaked ${leaked}`);
  }

  const limited = discoverApiFromTraffic(entries, { limit: 2 });
  assert.equal(limited.endpoints.length, 2);
  assert.equal(limited.totalEndpoints, 5);
  assert.equal(limited.truncated, true);

  const filtered = discoverApiFromTraffic(entries, { urlContains: "/login" });
  assert.equal(filtered.totalEndpoints, 1);
  assert.equal(filtered.endpoints[0].pathTemplate, "/login");

  const withStatic = discoverApiFromTraffic(entries, { includeStatic: true });
  assert.equal(withStatic.totalEndpoints, 7, "includeStatic admits the image and script entries too");
});

test("discoverApiFromTraffic: body shapes merge across calls under the 50-key budget", () => {
  const first: Record<string, number> = {};
  const second: Record<string, number> = {};
  for (let i = 0; i < 40; i++) first[`k${String(i).padStart(2, "0")}`] = i;
  for (let i = 0; i < 40; i++) second[`l${String(i).padStart(2, "0")}`] = i;
  const result = discoverApiFromTraffic(
    [
      entry({ id: 1, method: "POST", url: "https://a.example/x", postData: JSON.stringify(first) }),
      entry({ id: 2, method: "POST", url: "https://a.example/x", postData: JSON.stringify(second) }),
      entry({ id: 3, method: "POST", url: "https://a.example/y", postData: JSON.stringify({ v: "s" }) }),
      entry({ id: 4, method: "POST", url: "https://a.example/y", postData: JSON.stringify({ v: 42 }) }),
    ],
    {}
  );
  const x = result.endpoints.find((e) => e.pathTemplate === "/x");
  const xFields = x?.requestBodyShape?.fields as Record<string, unknown>;
  assert.equal(Object.keys(xFields).length, 50, "merged keys are capped at 50");
  assert.ok("k00" in xFields && "k39" in xFields && "l00" in xFields && "l09" in xFields);
  assert.ok(!("l10" in xFields), "later sorted keys fall off the budget first");

  const y = result.endpoints.find((e) => e.pathTemplate === "/y");
  assert.deepEqual(y?.requestBodyShape, {
    type: "object",
    fields: { v: { type: "union", of: [{ type: "number" }, { type: "string" }] } },
  });
});

test("discoverApiFromTraffic: nested credentials inside a param VALUE are scrubbed from samples", () => {
  const result = discoverApiFromTraffic(
    [
      entry({
        id: 1,
        url: "https://a.example/cb?next=/reset?code=NESTEDSECRET&x=1&redirect=https://idp.example/cb?access_token=TOPSECRET&page=2",
      }),
      // A nested assignment after a `;` inside the outer value: the `;`
      // separates assignments, so the token must be scrubbed too.
      entry({ id: 2, url: "https://a.example/cb?next=/cb?a=1;token=SEMICOLONSECRET" }),
      // Percent-encoded redirect target whose own benign `returnTo`
      // parameter carries a further nested credential: scrubbing must
      // rescan the benign assignment's value, not stop at its separator.
      entry({
        id: 3,
        url: "https://a.example/go?next=https%3A%2F%2Fidp.example%2Fcb%3FreturnTo%3D%2Freset%3Fcode%3DENCODEDSECRET",
      }),
    ],
    {}
  );
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("NESTEDSECRET"), serialized);
  assert.ok(!serialized.includes("TOPSECRET"), serialized);
  assert.ok(!serialized.includes("SEMICOLONSECRET"), serialized);
  assert.ok(!serialized.includes("ENCODEDSECRET"), serialized);
  const params = result.endpoints[0].queryParams;
  const next = params.find((p) => p.name === "next");
  assert.ok(next && next.sample.includes("[REDACTED]") && next.sample.includes("/reset"), JSON.stringify(params));
});

test("discoverApiFromTraffic: body-shape merging stays bounded across many disjoint-keyed calls", () => {
  // 300 calls × 100 disjoint keys each: without per-merge pruning the
  // accumulator (and every merge copy of it) grows into six figures.
  const entries: DiscoverTrafficLike[] = [];
  for (let i = 0; i < 300; i++) {
    const body: Record<string, number> = {};
    for (let k = 0; k < 100; k++) body[`e${i}k${String(k).padStart(3, "0")}`] = k;
    entries.push(
      entry({
        id: i + 1,
        method: "POST",
        url: "https://a.example/x",
        requestHeaders: { "content-type": "application/json" },
        postData: JSON.stringify(body),
      })
    );
  }
  const started = Date.now();
  const result = discoverApiFromTraffic(entries, {});
  assert.ok(Date.now() - started < 5000, "disjoint-key merging must stay fast");
  const fields = result.endpoints[0].requestBodyShape?.fields as Record<string, unknown>;
  assert.equal(Object.keys(fields).length, 50, "merged keys stay within the 50-key budget");
});

test("discoverApiFromTraffic: GraphQL operations are capped per endpoint in first-seen order", () => {
  const entries: DiscoverTrafficLike[] = [];
  for (let i = 0; i < 150; i++) {
    entries.push(
      entry({
        id: i + 1,
        method: "POST",
        url: "https://a.example/graphql",
        postData: JSON.stringify({ query: `query Op${i} { x }` }),
      })
    );
  }
  const result = discoverApiFromTraffic(entries, {});
  const ops = result.endpoints[0].graphqlOperations ?? [];
  assert.equal(ops.length, 100);
  assert.equal(ops[0], "Op0");
  assert.equal(ops[99], "Op99");
  // Per-entry extraction is capped too.
  const many = extractGraphqlOperations(
    entry({
      url: "https://a.example/graphql",
      method: "POST",
      postData: Array.from({ length: 300 }, (_, i) => `query Long${i}{x}`).join("\n"),
    })
  );
  assert.equal(many.length, 100);
});

// --- export_request -----------------------------------------------------------------

test("shellQuote: single-quoting with the '\\'' escape, newlines kept inside quotes", () => {
  assert.equal(shellQuote(""), "''");
  assert.equal(shellQuote("plain"), "'plain'");
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
  assert.equal(shellQuote("$(boom) `tick`"), "'$(boom) `tick`'");
  assert.equal(shellQuote("line1\nline2"), "'line1\nline2'");
});

const EXPORT_BODY = '{"note":"it\'s $(boom) `tick`\nsecond line"}';
const exportEntry = {
  method: "POST",
  url: "https://api.example/login?x=1",
  requestHeaders: {
    ":method": "POST",
    ":path": "/login?x=1",
    host: "api.example",
    connection: "keep-alive",
    "content-length": "999",
    "accept-encoding": "gzip",
    "content-type": "application/json",
    authorization: "Bearer token-1",
    "x-weird": "o'clock",
    cookie: "sid=real-secret-value",
  },
  postData: EXPORT_BODY,
  postBodyTruncated: false,
};

test("formatRequestExport curl: quoting, dropped headers, scrubbed cookie called out", () => {
  const out = formatRequestExport(exportEntry, "curl");
  assert.ok(out.startsWith("# Cookie header omitted"), out);
  assert.ok(!out.includes("real-secret-value"), "the cookie value must not be exported");
  assert.ok(!out.includes(":path") && !out.includes("-H 'host:") && !out.includes("content-length"), out);
  assert.ok(out.includes(`-H 'x-weird: o'\\''clock'`), out);
  assert.ok(out.includes(`--data-raw ${shellQuote(EXPORT_BODY)}`), out);
  assert.ok(out.includes("`tick`") && out.includes("$(boom)"), "command substitution stays inert inside single quotes");

  const withCookies = formatRequestExport(exportEntry, "curl", { allowCookies: true });
  assert.ok(withCookies.includes("-H 'cookie: sid=real-secret-value'"), withCookies);
  assert.ok(!withCookies.includes("# Cookie header omitted"), withCookies);
});

test("formatRequestExport fetch and httpie: same drops and warnings in each syntax", () => {
  const fetched = formatRequestExport(exportEntry, "fetch");
  assert.ok(fetched.startsWith("// Cookie header omitted"), fetched);
  assert.ok(fetched.includes(`body: ${JSON.stringify(EXPORT_BODY)}`), fetched);
  assert.ok(fetched.includes(`"x-weird": "o'clock"`), fetched);
  assert.ok(!fetched.includes("real-secret-value") && !fetched.includes('":path"'), fetched);

  const httpie = formatRequestExport(exportEntry, "httpie");
  assert.ok(httpie.startsWith("# Cookie header omitted"), httpie);
  assert.ok(httpie.includes("\nhttp --raw="), httpie);
  assert.ok(httpie.includes(`--raw=${shellQuote(EXPORT_BODY)}`), httpie);
  assert.ok(httpie.includes(`'x-weird:o'\\''clock'`), httpie);
  assert.ok(!httpie.includes("real-secret-value"), httpie);

  const truncated = formatRequestExport({ ...exportEntry, postBodyTruncated: true, postData: "PARTIAL-" }, "curl");
  assert.match(truncated, /^# WARNING: the captured request body was truncated/);
  assert.ok(!truncated.includes("PARTIAL-") && !truncated.includes("--data-raw"), truncated);

  // A captured URL cut at MAX_URL_BYTES (truncation marker included) must
  // never render as the snippet target: warn and substitute a placeholder
  // in every format, like replay_request refuses it outright.
  const markerUrl = "https://api.example/login?x=1\n[...TRUNCATED: showing 31 of 9000 bytes...]";
  for (const format of ["curl", "fetch", "httpie"] as const) {
    const out = formatRequestExport({ ...exportEntry, url: markerUrl, urlTruncated: true }, format);
    assert.match(out, /WARNING: the captured URL was truncated/, `${format}: ${out}`);
    assert.ok(!out.includes("TRUNCATED: showing"), `${format} kept the marker-laden URL: ${out}`);
    assert.ok(out.includes("https://example.com/<url-truncated>"), `${format} placeholder: ${out}`);
  }

  const bare = formatRequestExport(
    { method: "GET", url: "https://a.example/", requestHeaders: {}, postBodyTruncated: false },
    "curl"
  );
  assert.equal(bare, `curl -X 'GET' 'https://a.example/'`);

  // fetch() throws TypeError for a GET/HEAD body: omit it with a warning
  // (curl/httpie can still represent the captured request).
  const getFetch = formatRequestExport(
    { method: "GET", url: "https://a.example/x", requestHeaders: {}, postData: "abc", postBodyTruncated: false },
    "fetch"
  );
  assert.ok(!getFetch.includes("body:"), getFetch);
  assert.match(getFetch, /\/\/ WARNING:.*fetch\(\) cannot send one with GET/);
  const getCurl = formatRequestExport(
    { method: "GET", url: "https://a.example/x", requestHeaders: {}, postData: "abc", postBodyTruncated: false },
    "curl"
  );
  assert.ok(getCurl.includes("--data-raw 'abc'"), getCurl);
});

test("formatRequestExport: hostile methods are quoted in EVERY format (httpie regression)", () => {
  for (const method of ["x|id", "`id`", "$(id)", "a'b", "GET;id", "x&&id"]) {
    const hostile = { ...exportEntry, method };
    const httpie = formatRequestExport(hostile, "httpie");
    assert.ok(httpie.includes(shellQuote(method)), `${method}: httpie must shell-quote the method: ${httpie}`);
    assert.ok(!httpie.includes(`http ${method} `), `${method}: bare method in httpie: ${httpie}`);
    const curl = formatRequestExport(hostile, "curl");
    assert.ok(curl.includes(`curl -X ${shellQuote(method)}`), `${method}: curl quoting`);
    const fetched = formatRequestExport(hostile, "fetch");
    assert.ok(fetched.includes(`method: ${JSON.stringify(method)}`), `${method}: fetch quoting`);
  }
});

// --- replay headers -------------------------------------------------------------------

test("buildReplayHeaders: browser-managed headers dropped, remove/override are case-insensitive", () => {
  const out = buildReplayHeaders(
    {
      ":path": "/x",
      host: "a.example",
      cookie: "sid=1",
      origin: "https://a.example",
      "user-agent": "UA",
      "accept-encoding": "gzip",
      "access-control-request-headers": "x-a",
      connection: "keep-alive",
      authorization: "Bearer t",
      "X-Keep": "old",
      "X-Drop": "gone",
    },
    { "x-keep": "new", "x-add": "3" },
    ["x-drop"]
  );
  assert.deepEqual(out, { authorization: "Bearer t", "x-keep": "new", "x-add": "3" });
});

test("buildReplayHeaders: a __proto__ header name is stored as data, not swallowed", () => {
  const captured = Object.fromEntries([
    ["__proto__", "kept"],
    ["x-keep", "1"],
  ]);
  const out = buildReplayHeaders(captured, Object.fromEntries([["__proto__", "override"]]));
  assert.equal(Object.hasOwn(out, "__proto__"), true);
  assert.equal(out["__proto__"], "override");
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
});

test("buildReplayHeaders: overrides obey the same dropped-header rules as captured headers", () => {
  const out = buildReplayHeaders(
    { "x-keep": "1" },
    {
      Origin: "https://evil.example",
      "User-Agent": "UA",
      "Content-Length": "1",
      Cookie: "sid=planted",
      "Access-Control-Request-Method": "GET",
      ":path": "/x",
      "x-ok": "2",
    }
  );
  assert.deepEqual(out, { "x-keep": "1", "x-ok": "2" });
});

test("buildReplayHeaders/formatRequestExport: via, sec-* and proxy-* families are dropped", () => {
  const out = buildReplayHeaders(
    { "sec-ch-ua": "x", via: "1.1 p", "Proxy-Foo": "y", "x-keep": "1" },
    { "sec-fetch-mode": "cors", "Proxy-Bar": "z", "x-add": "2" }
  );
  assert.deepEqual(out, { "x-keep": "1", "x-add": "2" });
  // Export drops the same hop-by-hop families (proxy-* by prefix, via),
  // while sec-* client hints stay exportable for curl reproduction.
  const snippet = formatRequestExport(
    {
      method: "GET",
      url: "https://a.example/",
      requestHeaders: { via: "1.1 p", "Proxy-Foo": "y", "sec-ch-ua": "x", "x-keep": "1" },
    },
    "curl"
  );
  assert.ok(!snippet.includes("via:") && !snippet.includes("Proxy-Foo"), snippet);
  assert.ok(snippet.includes("sec-ch-ua: x"), snippet);
});

// --- set-cookie metadata ----------------------------------------------------------------

test(
  "parseSetCookieHeader / splitSetCookieHeader: attributes only, Expires commas are not splits",
  { timeout: 5000 },
  () => {
    assert.deepEqual(
      parseSetCookieHeader(
        "sid=secret-value; HttpOnly; Secure; SameSite=None; Domain=Example.COM; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT"
      ),
      { name: "sid", domain: "Example.COM", path: "/", secure: true, httpOnly: true, sameSite: "None" }
    );
    assert.deepEqual(parseSetCookieHeader("pref=dark; Path=/"), {
      name: "pref",
      path: "/",
      secure: false,
      httpOnly: false,
      sameSite: null,
    });
    // A bare token with no `=` is not a name-value pair: rejecting it keeps a
    // credential-shaped value out of the audit's cookie list entirely.
    assert.equal(parseSetCookieHeader("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig; Secure"), null);
    assert.equal(parseSetCookieHeader(""), null);
    assert.equal(parseSetCookieHeader("=value"), null);

    const combined =
      "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, b=2; HttpOnly; Expires=Thu, 22 Oct 2026 07:28:00 GMT";
    assert.deepEqual(splitSetCookieHeader(combined), [
      "a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/",
      "b=2; HttpOnly; Expires=Thu, 22 Oct 2026 07:28:00 GMT",
    ]);
    assert.deepEqual(
      splitSetCookieHeader(combined).map((c) => parseSetCookieHeader(c)?.name),
      ["a", "b"]
    );
    // Thousands of commas with empty names: no split qualifies, and the
    // scan stays linear (asserted by completion + exact passthrough).
    const hostile = "=x,".repeat(5000) + "=x";
    assert.deepEqual(splitSetCookieHeader(hostile), [hostile]);
    const manyReal = Array.from({ length: 1000 }, (_, i) => `c${i}=v`).join(", ");
    assert.equal(splitSetCookieHeader(manyReal).length, 1000);
  }
);

// --- audit_page ---------------------------------------------------------------------------

const HARDENED_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

function auditInput(
  overrides: {
    url?: string;
    headers?: Record<string, string> | null;
    traffic?: AuditTrafficLike[];
    forms?: AuditDomForm[];
    subresources?: { url: string; kind: string; integrity?: string | null }[];
  } = {}
): Parameters<typeof auditPage>[0] {
  return {
    url: overrides.url ?? "https://example.com/",
    documentHeaders: overrides.headers === undefined ? { ...HARDENED_HEADERS } : overrides.headers,
    traffic: overrides.traffic ?? [],
    dom: { forms: overrides.forms ?? [], subresources: overrides.subresources ?? [] },
  };
}

function auditEntry(overrides: Partial<AuditTrafficLike> & { url: string }): AuditTrafficLike {
  return { id: 1, method: "GET", resourceType: "script", ...overrides };
}

function findingIds(result: PageAudit): string[] {
  return result.findings.map((f) => f.id);
}

test("discoverApiFromTraffic: distinct query-param names per endpoint are capped during accumulation", () => {
  const many = Array.from({ length: 250 }, (_, i) => `p${i}=1`).join("&");
  const entries: DiscoverTrafficLike[] = [
    entry({ id: 1, url: `https://api.example/data?${many}` }),
    // p249 is past the per-endpoint insertion cap: its repeats must not be
    // retained/counted (without the cap it would top the list at 7).
    entry({ id: 2, url: `https://api.example/data?${"p249=1&".repeat(5)}p249=1` }),
  ];
  const result = discoverApiFromTraffic(entries, {});
  const endpoint = result.endpoints.find((e) => e.pathTemplate === "/data");
  assert.ok(endpoint !== undefined);
  assert.ok(
    endpoint.queryParams.every((q) => q.exampleCount <= 1),
    JSON.stringify(endpoint.queryParams.slice(0, 3))
  );
});

test("auditPage: a cookie flood stays bounded, and cookies past retention still deduct", () => {
  const clean = Array.from({ length: 2000 }, (_, i) => ({
    name: `a${String(i).padStart(4, "0")}`,
    secure: true,
    httpOnly: true,
    sameSite: "Lax" as const,
  }));
  const bad = Array.from({ length: 500 }, (_, i) => ({
    name: `b${String(i).padStart(4, "0")}`,
    secure: true,
    httpOnly: false,
    sameSite: "Lax" as const,
  }));
  const result = auditPage(
    auditInput({ traffic: [auditEntry({ url: "https://example.com/app.js", setCookies: [...clean, ...bad] })] })
  );
  // The 500 bad cookies are past the retention cap: no objects for them,
  // but their deductions still land (500 × low = score floored at 0).
  assert.equal(result.score, 0);
  assert.equal(result.cookies.length, 100);
  assert.ok(result.cookies.every((c) => !c.issues.includes("cookie-missing-httponly")));
  assert.ok(result.findings.length <= 100);
});

test("auditPage: a past-cap cookie repeated deducts once, and domain case does not duplicate identity", () => {
  const clean = Array.from({ length: 2000 }, (_, i) => ({
    name: `a${String(i).padStart(4, "0")}`,
    secure: true,
    httpOnly: true,
    sameSite: "Lax" as const,
  }));
  const badPastCap = {
    name: "pastcap",
    domain: "example.com",
    secure: true,
    httpOnly: false,
    sameSite: "Lax" as const,
  };
  // The same bad cookie set by ten later responses: one distinct cookie,
  // one low deduction (3) — not one per occurrence.
  const repeated = auditPage(
    auditInput({
      traffic: [
        auditEntry({ id: 1, url: "https://example.com/app.js", setCookies: clean }),
        ...Array.from({ length: 10 }, (_, i) =>
          auditEntry({ id: 2 + i, url: `https://example.com/r${i}.js`, setCookies: [badPastCap] })
        ),
      ],
    })
  );
  assert.equal(repeated.score, 97, "one distinct past-cap cookie deducts once");
  // Last write wins past the cap too: clean first, then the same cookie
  // without HttpOnly, charges the bad write's deduction.
  const worsened = auditPage(
    auditInput({
      traffic: [
        auditEntry({ id: 1, url: "https://example.com/app.js", setCookies: clean }),
        auditEntry({ id: 2, url: "https://example.com/r.js", setCookies: [{ ...badPastCap, httpOnly: true }] }),
        auditEntry({ id: 3, url: "https://example.com/r2.js", setCookies: [badPastCap] }),
      ],
    })
  );
  assert.equal(worsened.score, 97);

  // The same cookie under differently-cased domains is ONE cookie (last
  // write wins), not two entries with double deductions.
  const cased = auditPage(
    auditInput({
      traffic: [
        auditEntry({
          id: 1,
          url: "https://example.com/app.js",
          setCookies: [
            { name: "sid", domain: "Example.COM", secure: true, httpOnly: false, sameSite: "Lax" as const },
            { name: "sid", domain: "example.com", secure: true, httpOnly: true, sameSite: "Lax" as const },
          ],
        }),
      ],
    })
  );
  const sid = cased.cookies.filter((c) => c.name === "sid");
  assert.equal(sid.length, 1);
  assert.deepEqual(sid[0].issues, [], "the last (clean) write wins");
});

test("auditPage: cookie identity is host+path aware; dot/case domain spellings merge", () => {
  // Same name, no Domain attribute, set by two different hosts: distinct
  // cookies (the insecure first-party one must not be hidden by the
  // clean third-party write, or vice versa).
  const hosts = auditPage(
    auditInput({
      traffic: [
        auditEntry({
          id: 1,
          url: "https://example.com/app.js",
          setCookies: [{ name: "session", secure: false, httpOnly: false, sameSite: null }],
        }),
        auditEntry({
          id: 2,
          url: "https://tracker.example.net/app.js",
          setCookies: [{ name: "session", secure: true, httpOnly: true, sameSite: "Lax" as const }],
        }),
      ],
    })
  );
  assert.equal(hosts.cookies.filter((c) => c.name === "session").length, 2);
  assert.ok(findingIds(hosts).includes("cookie-missing-secure"), findingIds(hosts).join(","));

  // Same name/domain on different Paths are distinct cookies; the same
  // cookie spelled `.example.com` vs `example.com` is one.
  const paths = auditPage(
    auditInput({
      traffic: [
        auditEntry({
          id: 1,
          url: "https://example.com/app.js",
          setCookies: [
            { name: "sid", domain: ".example.com", path: "/", secure: false, httpOnly: true, sameSite: "Lax" as const },
            {
              name: "sid",
              domain: "EXAMPLE.com.",
              path: "/app",
              secure: true,
              httpOnly: true,
              sameSite: "Lax" as const,
            },
            { name: "sid", domain: "example.com", path: "/", secure: true, httpOnly: true, sameSite: "Lax" as const },
          ],
        }),
      ],
    })
  );
  const sids = paths.cookies.filter((c) => c.name === "sid");
  assert.equal(sids.length, 2, JSON.stringify(sids));
  assert.deepEqual(sids.map((c) => c.path).sort(), ["/", "/app"]);
});

test("auditPage: documentHeaders null means unknown — no missing-header findings", () => {
  const result = auditPage(auditInput({ headers: null }));
  assert.deepEqual(result.headers.missing, []);
  assert.deepEqual(result.headers.present, {});
  const headerFindings = findingIds(result).filter((id) =>
    /csp-missing|hsts-missing|x-content-type-options-missing|frame-protection-missing|referrer-policy-missing|permissions-policy-missing/.test(
      id
    )
  );
  assert.deepEqual(headerFindings, []);
  // A captured EMPTY header set is different: every monitored header is
  // genuinely missing.
  const empty = auditPage(auditInput({ headers: {} }));
  assert.ok(findingIds(empty).includes("csp-missing"));
  assert.equal(empty.headers.missing.length, 6);
});

test("auditPage: CSP first directive wins; comma-joined fields are intersecting policies", () => {
  const dup = (csp: string) =>
    auditPage(auditInput({ headers: { ...HARDENED_HEADERS, "content-security-policy": csp } }));
  // Duplicate directive: browsers honour the first (`'self'`), so the
  // later 'unsafe-inline' is NOT effective.
  assert.ok(!findingIds(dup("script-src 'self'; script-src 'unsafe-inline'")).includes("csp-unsafe-inline"));
  assert.ok(findingIds(dup("script-src 'unsafe-inline'; script-src 'self'")).includes("csp-unsafe-inline"));
  // Two comma-joined CSP fields are separate policies enforced by
  // intersection: inline is allowed only if EVERY policy allows it.
  assert.ok(!findingIds(dup("script-src 'self', script-src 'unsafe-inline'")).includes("csp-unsafe-inline"));
  assert.ok(findingIds(dup("script-src 'unsafe-inline', script-src 'unsafe-inline'")).includes("csp-unsafe-inline"));
  // A wildcard named by only one of two policies is narrowed by the other.
  assert.ok(!findingIds(dup("img-src *, img-src 'self'")).includes("csp-wildcard-source"));
  assert.ok(findingIds(dup("img-src *, img-src *")).includes("csp-wildcard-source"));
  // Thousands of comma-joined directive tokens (one policy each): the
  // wildcard scan stays correct — and linear — at that scale.
  const many = Array.from({ length: 2000 }, (_, i) => `d${i} *`).join(", ");
  const manyResult = dup(many);
  const wildcards = manyResult.findings.filter((f) => f.id === "csp-wildcard-source");
  assert.equal(wildcards.length, 100, "findings cap at 100 (every directive wildcarded in its only policy)");
  const narrowed = dup(`${many}, d0 'self'`);
  assert.ok(
    !narrowed.findings.some((f) => f.id === "csp-wildcard-source" && f.evidence.directive === "d0"),
    "a later non-wildcard policy narrows d0"
  );
});

test("auditPage: an empty frame-ancestors directive is not clickjacking protection", () => {
  const headers: Record<string, string> = {
    ...HARDENED_HEADERS,
    "content-security-policy": "default-src 'self'; frame-ancestors",
  };
  delete headers["x-frame-options"];
  const result = auditPage(auditInput({ headers }));
  assert.ok(findingIds(result).includes("frame-protection-missing"), findingIds(result).join(","));
});

test("auditPage: a fully hardened HTTPS page scores 100 with no findings", () => {
  const result = auditPage(auditInput());
  assert.deepEqual(result.findings, []);
  assert.equal(result.score, 100);
  assert.deepEqual(result.headers.missing, []);
  assert.deepEqual(Object.keys(result.headers.present).sort(), Object.keys(HARDENED_HEADERS).sort());
});

test("auditPage: each missing/weak header is its own finding, scored and sorted", () => {
  const cases: { name: string; mutate: (h: Record<string, string>) => void; id: string; severity: string }[] = [
    {
      name: "missing CSP",
      mutate: (h) => delete h["content-security-policy"],
      id: "csp-missing",
      severity: "medium",
    },
    {
      name: "missing HSTS on https",
      mutate: (h) => delete h["strict-transport-security"],
      id: "hsts-missing",
      severity: "medium",
    },
    {
      name: "short HSTS",
      mutate: (h) => (h["strict-transport-security"] = "max-age=3600"),
      id: "hsts-short-max-age",
      severity: "low",
    },
    {
      name: "HSTS without max-age",
      mutate: (h) => (h["strict-transport-security"] = "includeSubDomains"),
      id: "hsts-max-age-invalid",
      severity: "low",
    },
    {
      name: "missing XCTO",
      mutate: (h) => delete h["x-content-type-options"],
      id: "x-content-type-options-missing",
      severity: "low",
    },
    {
      name: "invalid XCTO",
      mutate: (h) => (h["x-content-type-options"] = "sniff"),
      id: "x-content-type-options-invalid",
      severity: "low",
    },
    {
      name: "no frame protection",
      mutate: (h) => {
        delete h["x-frame-options"];
        h["content-security-policy"] = "default-src 'self'; script-src 'self'";
      },
      id: "frame-protection-missing",
      severity: "medium",
    },
    {
      name: "invalid XFO",
      mutate: (h) => {
        h["x-frame-options"] = "ALLOWALL";
        h["content-security-policy"] = "default-src 'self'; script-src 'self'";
      },
      id: "x-frame-options-invalid",
      severity: "low",
    },
    {
      name: "missing Referrer-Policy",
      mutate: (h) => delete h["referrer-policy"],
      id: "referrer-policy-missing",
      severity: "low",
    },
    {
      name: "missing Permissions-Policy",
      mutate: (h) => delete h["permissions-policy"],
      id: "permissions-policy-missing",
      severity: "low",
    },
  ];
  for (const c of cases) {
    const headers = { ...HARDENED_HEADERS };
    c.mutate(headers);
    const result = auditPage(auditInput({ headers }));
    const found = result.findings.find((f) => f.id === c.id);
    assert.ok(found, `${c.name}: expected ${c.id} in ${findingIds(result).join(",")}`);
    assert.equal(found.severity, c.severity, c.name);
  }
});

test("auditPage: CSP weakness checks follow the effective directive", () => {
  const weak = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy":
          "default-src * 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      },
    })
  );
  const ids = findingIds(weak);
  assert.ok(ids.includes("csp-unsafe-inline"), ids.join(","));
  assert.ok(ids.includes("csp-unsafe-eval"), ids.join(","));
  assert.ok(ids.includes("csp-unsafe-inline-style"), ids.join(","));
  const wildcards = weak.findings.filter((f) => f.id === "csp-wildcard-source");
  assert.equal(wildcards.length, 1, "only default-src carries the wildcard");
  assert.ok(!ids.includes("csp-missing"));

  // With no script-src, default-src is the effective script policy.
  const fallback = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy": "default-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    })
  );
  assert.ok(findingIds(fallback).includes("csp-unsafe-inline"));
});

test("auditPage: CSP elem/attr fallback chains, keyword case, and ALLOW-FROM", () => {
  // script-src-elem 'unsafe-inline' governs inline <script> even under a
  // strict script-src/default-src.
  const elem = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy": "default-src 'self'; script-src-elem 'unsafe-inline'; frame-ancestors 'none'",
      },
    })
  );
  assert.ok(findingIds(elem).includes("csp-unsafe-inline"), findingIds(elem).join(","));
  assert.equal(elem.findings.find((f) => f.id === "csp-unsafe-inline")?.evidence.directive, "script-src-elem");
  const attr = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy": "default-src 'self'; style-src-attr 'unsafe-inline'; frame-ancestors 'none'",
      },
    })
  );
  assert.ok(findingIds(attr).includes("csp-unsafe-inline-style"), findingIds(attr).join(","));
  // Keywords are case-insensitive in the CSP grammar.
  const upper = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy":
          "default-src 'self'; script-src 'self' 'UNSAFE-INLINE' 'Unsafe-Eval'; frame-ancestors 'none'",
      },
    })
  );
  assert.ok(findingIds(upper).includes("csp-unsafe-inline"));
  assert.ok(findingIds(upper).includes("csp-unsafe-eval"));
  // ALLOW-FROM is ignored by modern browsers: not frame protection.
  const allowFrom = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy": "default-src 'self'; script-src 'self'",
        "x-frame-options": "ALLOW-FROM https://example.com",
      },
    })
  );
  assert.ok(findingIds(allowFrom).includes("x-frame-options-invalid"), findingIds(allowFrom).join(","));
});

test("auditPage: HTTP document, CORS wildcard+credentials, and version disclosure", () => {
  const result = auditPage(
    auditInput({
      url: "http://example.com/",
      headers: { ...HARDENED_HEADERS, server: "nginx/1.18.0", "x-powered-by": "Express" },
      traffic: [
        auditEntry({
          url: "https://example.com/api",
          resourceType: "fetch",
          responseHeaders: {
            "access-control-allow-origin": "*",
            "access-control-allow-credentials": "true",
          },
        }),
        auditEntry({
          url: "https://example.com/safe",
          resourceType: "fetch",
          responseHeaders: { "access-control-allow-origin": "*", "access-control-allow-credentials": "false" },
        }),
      ],
    })
  );
  const ids = findingIds(result);
  assert.ok(ids.includes("insecure-document"));
  assert.ok(!ids.includes("hsts-missing"), "HSTS absence is only judged over HTTPS");
  assert.equal(ids.filter((i) => i === "cors-wildcard-with-credentials").length, 1);
  assert.ok(ids.includes("server-version-disclosure"));
  assert.ok(ids.includes("x-powered-by-header-disclosure"), "no version digits: info, not version disclosure");
  // Sorted by severity: high findings lead.
  assert.equal(result.findings[0].severity, "high");
  assert.ok(result.score < 100);
});

test("auditPage: comma-joined duplicate headers parse as the fields they came from", () => {
  // allHeaders() comma-joins two CSP fields into one value; frame-ancestors
  // in the second field must still count as frame protection, and two
  // DENY/nosniff fields must not read as invalid values.
  const result = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy": "default-src 'self', frame-ancestors 'none'",
        "x-frame-options": "DENY, DENY",
        "x-content-type-options": "nosniff, nosniff",
      },
    })
  );
  const ids = findingIds(result);
  assert.ok(!ids.includes("frame-protection-missing"), ids.join(","));
  assert.ok(!ids.includes("x-frame-options-invalid"), ids.join(","));
  assert.ok(!ids.includes("x-content-type-options-invalid"), ids.join(","));
});

test("auditPage: CSP wildcard scan covers every directive, not a fixed list", () => {
  const result = auditPage(
    auditInput({
      headers: {
        ...HARDENED_HEADERS,
        "content-security-policy": "default-src 'self'; script-src 'self'; frame-ancestors *; child-src *",
      },
    })
  );
  const wildcards = result.findings.filter((f) => f.id === "csp-wildcard-source");
  assert.deepEqual(wildcards.map((f) => f.evidence.directive).sort(), ["child-src", "frame-ancestors"]);
  assert.ok(!findingIds(result).includes("frame-protection-missing"), "frame-ancestors still suppresses it");
});

test("auditPage: cookies/forms past the return caps still produce findings and affect the score", () => {
  const cleanCookies = Array.from({ length: 100 }, (_, i) => ({
    name: `a${String(i).padStart(3, "0")}`,
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
  }));
  const withWeakLast = auditPage(
    auditInput({
      traffic: [
        auditEntry({
          url: "https://example.com/",
          resourceType: "document",
          setCookies: [...cleanCookies, { name: "zzz", secure: false, httpOnly: false, sameSite: null }],
        }),
      ],
    })
  );
  assert.equal(withWeakLast.cookies.length, 100, "returned list stays capped");
  assert.ok(!withWeakLast.cookies.some((c) => c.name === "zzz"));
  assert.ok(
    withWeakLast.findings.some((f) => f.evidence.cookie === "zzz"),
    "the 101st cookie still produced findings"
  );
  assert.ok(withWeakLast.score < 100, "and still cost score");

  const cleanForms = Array.from({ length: 50 }, () => ({
    action: "https://example.com/ok",
    method: "GET",
    hasPasswordField: false,
  }));
  const withPassword51st = auditPage(
    auditInput({
      forms: [...cleanForms, { action: "http://example.com/login", method: "POST", hasPasswordField: true }],
    })
  );
  assert.equal(withPassword51st.forms.length, 50, "returned list stays capped");
  assert.ok(
    findingIds(withPassword51st).includes("password-form-insecure-action"),
    "the 51st form still produced its finding"
  );
});

test("auditPage: cookie flags come from metadata, issues and findings agree", () => {
  const result = auditPage(
    auditInput({
      traffic: [
        auditEntry({
          url: "https://example.com/",
          resourceType: "document",
          setCookies: [
            { name: "weak", secure: false, httpOnly: false, sameSite: null },
            { name: "nonebad", secure: false, httpOnly: true, sameSite: "None" },
            { name: "good", secure: true, httpOnly: true, sameSite: "Strict", domain: "example.com" },
          ],
        }),
      ],
    })
  );
  assert.deepEqual(
    result.cookies.find((c) => c.name === "good"),
    {
      name: "good",
      domain: "example.com",
      flags: { secure: true, httpOnly: true, sameSite: "Strict" },
      issues: [],
    }
  );
  assert.deepEqual(result.cookies.find((c) => c.name === "weak")?.issues, [
    "cookie-missing-secure",
    "cookie-missing-httponly",
    "cookie-missing-samesite",
  ]);
  assert.deepEqual(
    result.cookies.find((c) => c.name === "nonebad")?.issues,
    ["cookie-samesite-none-without-secure"],
    "SameSite=None without Secure replaces the plain missing-Secure issue"
  );
  const ids = findingIds(result);
  for (const id of [
    "cookie-missing-secure",
    "cookie-missing-httponly",
    "cookie-missing-samesite",
    "cookie-samesite-none-without-secure",
  ]) {
    assert.ok(ids.includes(id), `${id} in ${ids.join(",")}`);
  }
  assert.ok(!JSON.stringify(result).includes("secret"), "no cookie value can appear: only metadata was supplied");
});

test("auditPage: mixed content and insecure/password forms", () => {
  const mixed = auditPage(
    auditInput({
      traffic: [auditEntry({ url: "http://example.com/x.js", resourceType: "script" })],
      // The same /x.js in the DOM must NOT double-count: dedup is by
      // URL+kind across sources, traffic preferred.
      subresources: [
        { url: "http://cdn.other.net/i.png", kind: "image" },
        { url: "http://example.com/x.js", kind: "script" },
      ],
    })
  );
  assert.deepEqual(
    mixed.mixedContent.map((m) => [m.url, m.source]),
    [
      ["http://cdn.other.net/i.png", "dom"],
      ["http://example.com/x.js", "traffic"],
    ]
  );
  assert.ok(findingIds(mixed).includes("mixed-content"));
  assert.equal(mixed.findings.find((f) => f.id === "mixed-content")?.evidence.count, 2, "one entry per subresource");

  // Two distinct HTTP subresources whose URLs share a 500-char prefix are
  // still two subresources: dedup keys on the untruncated URL.
  const longPrefix = `http://example.com/${"a".repeat(600)}`;
  const longTwins = auditPage(
    auditInput({
      traffic: [
        auditEntry({ url: `${longPrefix}1`, resourceType: "script" }),
        auditEntry({ url: `${longPrefix}2`, resourceType: "script" }),
      ],
    })
  );
  assert.equal(longTwins.mixedContent.length, 2);
  assert.equal(longTwins.findings.find((f) => f.id === "mixed-content")?.evidence.count, 2);

  const passwordOnHttpAction = auditPage(
    auditInput({
      url: "http://example.com/",
      headers: HARDENED_HEADERS,
      forms: [{ action: "http://example.com/login", method: "post", hasPasswordField: true }],
    })
  );
  assert.ok(findingIds(passwordOnHttpAction).includes("password-form-insecure-action"));
  assert.deepEqual(passwordOnHttpAction.forms, [
    { action: "http://example.com/login", method: "POST", insecure: true, hasPasswordField: true },
  ]);

  const passwordOnHttpPage = auditPage(
    auditInput({
      url: "http://example.com/",
      headers: HARDENED_HEADERS,
      forms: [{ action: "https://example.com/login", method: "post", hasPasswordField: true }],
    })
  );
  assert.ok(findingIds(passwordOnHttpPage).includes("password-field-on-insecure-page"));

  const downgrade = auditPage(
    auditInput({
      forms: [{ action: "http://example.com/search", method: "get", hasPasswordField: false }],
    })
  );
  assert.ok(findingIds(downgrade).includes("form-insecure-action"));
  assert.ok(!findingIds(downgrade).includes("password-form-insecure-action"));
});

test("auditPage: third-party definition, SRI on cross-origin (not just third-party) resources", () => {
  assert.equal(isThirdPartyHost("cdn.example.com", "example.com"), false);
  assert.equal(isThirdPartyHost("example.com", "www.example.com"), false);
  assert.equal(isThirdPartyHost("cdn.other.net", "example.com"), true);
  assert.equal(isThirdPartyHost("other.co.uk", "example.co.uk"), false, "last-two-labels heuristic, documented");
  assert.equal(isThirdPartyHost("127.0.0.1", "localhost"), true);
  assert.equal(isThirdPartyHost("10.0.0.1", "127.0.0.1"), true, "IP literals compare whole-host");
  assert.equal(registrableSuffix("a.b.example.com"), "example.com");

  const result = auditPage(
    auditInput({
      traffic: [
        auditEntry({ url: "https://cdn.other.net/lib.js", resourceType: "script", sizeBytes: 500 }),
        auditEntry({ url: "https://cdn.other.net/pic.png", resourceType: "image", sizeBytes: 700 }),
        auditEntry({ url: "https://api.example.com/data", resourceType: "fetch", sizeBytes: 10 }),
      ],
      subresources: [
        { url: "https://sub.example.com/a.js", kind: "script", integrity: null },
        { url: "https://example.com/b.js", kind: "script", integrity: null },
        { url: "https://cdn.other.net/c.css", kind: "stylesheet", integrity: "sha384-abc" },
      ],
    })
  );
  assert.deepEqual(result.thirdParties, [
    { domain: "cdn.other.net", requests: 2, types: ["image", "script"], bytes: 1200 },
  ]);
  const ids = findingIds(result);
  assert.ok(ids.includes("missing-subresource-integrity"), "sub.example.com is cross-origin even though first-party");
  assert.equal(
    result.findings.filter((f) => f.id === "missing-subresource-integrity").length,
    1,
    "same-origin b.js is exempt and c.css has integrity"
  );
  assert.ok(ids.includes("third-party-scripts"));
  const thirdParty = result.findings.find((f) => f.id === "third-party-scripts");
  assert.deepEqual(thirdParty?.evidence, { domains: ["cdn.other.net"], count: 1 });
});

// --- performance -------------------------------------------------------------------------

test("rateMetric: published thresholds, boundaries inclusive on the better side", () => {
  assert.equal(rateMetric(2500, 2500, 4000), "good");
  assert.equal(rateMetric(2501, 2500, 4000), "needs-improvement");
  assert.equal(rateMetric(4000, 2500, 4000), "needs-improvement");
  assert.equal(rateMetric(4001, 2500, 4000), "poor");
  assert.equal(rateMetric(0.1, 0.1, 0.25), "good");
  assert.equal(rateMetric(0.26, 0.1, 0.25), "poor");
  assert.equal(rateMetric(null, 800, 1800), null);
  assert.equal(rateMetric(undefined, 800, 1800), null);
  assert.equal(rateMetric(-1, 2500, 4000), null, "a negative (invalid) metric is missing, not good");
});

test("shapePerformanceMetrics: nulls stay null, top-10s rank, memory only when reported", () => {
  const empty = shapePerformanceMetrics({ url: "https://a.example/", navigation: null, paint: null, cls: null });
  assert.deepEqual(empty.navigation, {
    ttfbMs: null,
    domContentLoadedMs: null,
    loadMs: null,
    transferSize: null,
    type: null,
  });
  assert.deepEqual(empty.paint, { fcpMs: null, lcpMs: null });
  assert.equal(empty.cls, null);
  assert.deepEqual(empty.longTasks, { count: null, totalMs: null }, "unreported long tasks are null, not fabricated");
  assert.deepEqual(empty.resources, { count: 0, byType: {}, slowest: [], largest: [] });
  assert.deepEqual(empty.ratings, { lcp: null, cls: null, ttfb: null, fcp: null });
  assert.ok(!("memory" in empty));

  const resources = Array.from({ length: 12 }, (_, i) => ({
    url: `https://a.example/r${i}`,
    durationMs: i * 100,
    transferSize: (12 - i) * 1000,
    initiatorType: i % 2 === 0 ? "img" : "script",
  }));
  const full = shapePerformanceMetrics({
    url: "https://a.example/",
    navigation: { ttfbMs: 900.4, domContentLoadedMs: 1200, loadMs: 2000, transferSize: 4567, type: "navigate" },
    paint: {
      fcpMs: 1000,
      lcpMs: 2600,
      lcpElement: { tag: "DIV", id: "hero", className: "big  hero-text extra more" },
    },
    cls: 0.31234,
    longTasks: { count: 3, totalMs: 240.6 },
    resources,
    resourceTotal: 99,
    memory: { usedJSHeapSize: 1000, totalJSHeapSize: 2000, jsHeapSizeLimit: 4000 },
  });
  assert.equal(full.navigation.ttfbMs, 900);
  assert.equal(full.paint.lcpElement, "div#hero.big.hero-text.extra");
  assert.equal(full.cls, 0.3123);
  assert.deepEqual(full.ratings, { lcp: "needs-improvement", cls: "poor", ttfb: "needs-improvement", fcp: "good" });
  assert.equal(full.resources.count, 99, "the timeline total wins over the capped raw list");
  assert.equal(full.resources.slowest.length, 10);
  assert.equal(full.resources.slowest[0].url, "https://a.example/r11", "duration 1100 is slowest");
  assert.equal(full.resources.largest[0].url, "https://a.example/r0", "transfer 12000 is largest");
  assert.equal(full.resources.byType.img, 6);
  assert.deepEqual(full.memory, { usedJSHeapSize: 1000, totalJSHeapSize: 2000, jsHeapSizeLimit: 4000 });
  assert.deepEqual(full.longTasks, { count: 3, totalMs: 241 });
});

test("clsFromShifts: largest session-window sum, not the lifetime total", () => {
  const spaced = [0, 2000, 4000, 6000, 8000].map((startTime) => ({ value: 0.06, startTime }));
  assert.equal(clsFromShifts(spaced), 0.06, "five 0.06 shifts 2s apart are five windows of 0.06, not 0.30");
  const dense = [0, 500, 1000, 1500].map((startTime) => ({ value: 0.05, startTime }));
  assert.ok(Math.abs(clsFromShifts(dense) - 0.2) < 1e-9, "shifts inside one window sum");
  // A window spanning >5s rolls over even with <1s gaps.
  const longWindow = [0, 900, 1800, 2700, 3600, 4500, 5400].map((startTime) => ({ value: 0.05, startTime }));
  assert.ok(Math.abs(clsFromShifts(longWindow) - 0.3) < 1e-9, "the first six (0..4500) fit one 5s window");
  // Recent-input shifts never count, and empty input is a clean 0.
  assert.equal(clsFromShifts([{ value: 1, startTime: 0, hadRecentInput: true }]), 0);
  assert.equal(clsFromShifts([]), 0);
  const shaped = shapePerformanceMetrics({
    url: "https://a.example/",
    navigation: null,
    paint: null,
    cls: null,
    layoutShifts: spaced,
  });
  assert.equal(shaped.cls, 0.06);
  assert.equal(shaped.ratings.cls, "good", "0.06 rates good; the lifetime sum 0.30 would rate poor");
});

// --- snapshot diff -------------------------------------------------------------------------

test("maskSnapshotRefs: main-frame and iframe refs mask to one placeholder", () => {
  assert.equal(
    maskSnapshotRefs(`  - button "Go" [ref=e3] [cursor=pointer]`),
    `  - button "Go" [ref={ref}] [cursor=pointer]`
  );
  assert.equal(maskSnapshotRefs(`    - button "Inner" [ref=f1e2]`), `    - button "Inner" [ref={ref}]`);
  assert.equal(maskSnapshotRefs(`- text: [ref=not-a-token]`), `- text: [ref=not-a-token]`);
});

test("diffSnapshotTexts: no change is header-only", () => {
  const text = `- generic [ref=e1]:\n  - heading "T" [ref=e2]`;
  const diff = diffSnapshotTexts(text, text);
  assert.ok(diff !== null);
  assert.match(diff, /^\[snapshot diff: 0 added, 0 removed; 2 -> 2 lines\. All refs in the new snapshot are valid/);
  assert.equal(diff.split("\n").length, 1);
});

test("diffSnapshotTexts: an insertion renumbers later refs but diffs by masked content", () => {
  const prev = [`- generic [ref=e1]:`, `  - heading "T" [ref=e2]`, `  - button "Old" [ref=e3]`].join("\n");
  const next = [
    `- generic [ref=e1]:`,
    `  - heading "T" [ref=e2]`,
    `  - button "Added" [ref=e3]`,
    `  - button "Old" [ref=e4]`,
  ].join("\n");
  const diff = diffSnapshotTexts(prev, next);
  assert.ok(diff !== null);
  const lines = diff.split("\n");
  assert.match(lines[0], /1 added, 0 removed; 3 -> 4 lines/);
  assert.match(lines[0], /All refs in the new snapshot are valid, including refs on lines not shown/);
  // The generic ancestor is context; the added line carries its NEW ref;
  // the renumbered Old line is (correctly) not a change at all.
  assert.deepEqual(lines.slice(1), [`  - generic [ref=e1]:`, `+   - button "Added" [ref=e3]`]);
});

test("diffSnapshotTexts: removals mask the stale ref; changes pair a masked remove with a new-ref add", () => {
  const prev = [`- generic [ref=e1]:`, `  - button "Added" [ref=e3]`, `  - button "Old" [ref=e4]`].join("\n");
  const next = [`- generic [ref=e1]:`, `  - button "New" [ref=e3]`].join("\n");
  const diff = diffSnapshotTexts(prev, next);
  assert.ok(diff !== null);
  assert.match(diff.split("\n")[0], /1 added, 2 removed/);
  assert.ok(diff.includes(`-   - button "Added" [ref=removed]`), diff);
  assert.ok(diff.includes(`-   - button "Old" [ref=removed]`), diff);
  assert.ok(diff.includes(`+   - button "New" [ref=e3]`), diff);
  assert.ok(!diff.includes("[ref=e4]"), "removed lines never carry a would-be-usable ref");
});

test("diffSnapshotTexts: context walks the full ancestor chain, duplicates stay minimal, huge inputs decline", () => {
  const prev = [`- generic [ref=e1]:`, `  - generic [ref=e2]:`, `    - button "Keep" [ref=e3]`].join("\n");
  const next = [
    `- generic [ref=e1]:`,
    `  - generic [ref=e2]:`,
    `    - button "Keep" [ref=e3]`,
    `    - button "Added" [ref=e4]`,
  ].join("\n");
  const diff = diffSnapshotTexts(prev, next);
  assert.ok(diff !== null);
  assert.deepEqual(diff.split("\n").slice(1), [
    `  - generic [ref=e1]:`,
    `    - generic [ref=e2]:`,
    `+     - button "Added" [ref=e4]`,
  ]);

  const dupPrev = [`- text: x`, `- text: x`, `- text: y`].join("\n");
  const dupNext = [`- text: x`, `- text: x`, `- text: x`, `- text: y`].join("\n");
  const dupDiff = diffSnapshotTexts(dupPrev, dupNext);
  assert.ok(dupDiff !== null);
  assert.ok(dupDiff.includes("1 added, 0 removed"), dupDiff);

  const huge = Array.from({ length: 3000 }, (_, i) => `- text: line ${i}`).join("\n");
  assert.equal(diffSnapshotTexts(huge, huge), null, "over the LCS size guard the caller must fall back to full");
});

test("diffSnapshotTexts: a flat page emptied/rebuilt stays linear (ancestor marking regression)", () => {
  // 20k sibling buttons under one root: the old per-change upward rescan
  // walked ~20k lines per removed line. The LCS guard passes (1×20k),
  // so this exercises the ancestor pass specifically.
  const root = `- generic [ref=e1]:`;
  const buttons = Array.from({ length: 20000 }, (_, i) => `  - button "B${i}" [ref=e${i + 2}]`);
  const prev = [root, ...buttons].join("\n");
  const emptied = diffSnapshotTexts(prev, root);
  assert.ok(emptied !== null);
  assert.match(emptied.split("\n")[0], /0 added, 20000 removed/);
  assert.ok(emptied.includes(`  ${root}`), "the root ancestor is context for removals");
  const rebuilt = diffSnapshotTexts(root, prev);
  assert.ok(rebuilt !== null);
  assert.match(rebuilt.split("\n")[0], /20000 added, 0 removed/);
});
