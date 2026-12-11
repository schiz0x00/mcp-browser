// End-to-end coverage of the round-4 insight tools against real Chromium:
// discover_api (templating, counts, body-shape types without values,
// credential-sample redaction, GraphQL operation), export_request (curl/
// fetch/httpie snippets) and replay_request (in-page re-send, body/header
// overrides, the GET-with-body refusal, refs invalidated), audit_page
// (weak vs hardened fixture findings, cookie values never present),
// performance_metrics (navigation populated, slow resource ranked first),
// snapshot diffing (small diff, working ref, URL-change and first-snapshot
// fallbacks), and the audit-site prompt.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_MARKER, FIXTURE_WEAK_COOKIE_SECRET, FIXTURE_HARDENED_COOKIE_SECRET } from "./harness";
import { connect, eventually, type Driver } from "./mcp-client";

interface TrafficEntryShape {
  id: number;
  method: string;
  url: string;
  status?: number;
  postBodyTruncated?: boolean;
  urlTruncated?: boolean;
}

interface DiscoveredEndpoint {
  method: string;
  origin: string;
  pathTemplate: string;
  calls: number;
  statuses: Record<string, number>;
  queryParams: { name: string; exampleCount: number; sample: string }[];
  requestBodyShape?: { type: string; fields?: Record<string, { type: string }> };
  graphqlOperations?: string[];
}

interface DiscoveredApi {
  origins: string[];
  endpoints: DiscoveredEndpoint[];
  totalEndpoints: number;
  truncated: boolean;
}

interface AuditResult {
  url: string;
  score: number;
  findings: { id: string; severity: string }[];
  headers: { present: Record<string, string>; missing: string[] };
  thirdParties: { domain: string; requests: number; types: string[]; bytes: number }[];
  cookies: { name: string; flags: { secure: boolean; httpOnly: boolean; sameSite: string | null }; issues: string[] }[];
  mixedContent: unknown[];
  forms: { action: string; method: string; insecure: boolean; hasPasswordField: boolean }[];
}

interface ReplayResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  mimeType: string | null;
  sizeBytes: number;
  body?: string;
  bodyNote?: string;
  durationMs: number;
  trafficId: number;
}

interface PerfResult {
  url: string;
  navigation: { ttfbMs: number | null; domContentLoadedMs: number | null; loadMs: number | null; type: string | null };
  paint: { fcpMs: number | null; lcpMs: number | null; lcpElement?: string };
  cls: number | null;
  longTasks: { count: number; totalMs: number };
  resources: {
    count: number;
    byType: Record<string, number>;
    slowest: { url: string; durationMs: number | null }[];
    largest: { url: string }[];
  };
  ratings: { lcp: string | null; cls: string | null; ttfb: string | null; fcp: string | null };
}

function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line as string);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return (m as RegExpExecArray)[1];
}

test("mcp-browser e2e: insight tools", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;
  const snapshot = async (args: Record<string, unknown> = {}) =>
    (await driver.callTool("snapshot", args)).content[0]?.text ?? "";
  const traffic = async (needle: string) =>
    (await driver.callJson<{ requests: TrafficEntryShape[] }>("get_traffic", { urlContains: needle })).requests;
  const auditIds = (result: AuditResult) => result.findings.map((f) => f.id);

  // Shared setup: each subtest navigates itself, so any subtest can run
  // alone via --test-name-pattern without depending on a sibling's page.
  const navigateToInsightApi = async () => {
    await driver.callTool("clear_traffic");
    await driver.callTool("navigate", { url: url("insight-api"), waitUntil: "load" });
    await driver.callTool("wait_for_text", { text: "insight:done", timeoutMs: 10000 });
  };

  await t.test(
    "discover_api templates ids/uuids, redacts credential samples, shapes bodies by type, names GraphQL ops",
    async () => {
      await navigateToInsightApi();

      const discovered = await eventually(async () => {
        const result = await driver.callJson<DiscoveredApi>("discover_api");
        const login = result.endpoints.find((e) => e.pathTemplate === "/api/login");
        return login?.statuses["200"] === 1 ? result : undefined;
      }, "discover_api to see the completed login call");
      assert.deepEqual(discovered.origins, [new URL(harness.fixtureUrl).origin]);
      assert.equal(discovered.truncated, false);

      const users = discovered.endpoints.find((e) => e.method === "GET" && e.pathTemplate === "/api/users/{id}");
      assert.ok(users, JSON.stringify(discovered.endpoints));
      assert.equal(users.calls, 2, "users/1 and users/2 collapse into one endpoint");
      assert.deepEqual(users.statuses, { "200": 2 });

      const posts = discovered.endpoints.find((e) => e.pathTemplate === "/api/users/{uuid}/posts");
      assert.ok(posts, JSON.stringify(discovered.endpoints));
      assert.equal(posts.calls, 1);
      assert.deepEqual(
        posts.queryParams.find((p) => p.name === "page"),
        {
          name: "page",
          exampleCount: 1,
          sample: "1",
        }
      );
      assert.equal(posts.queryParams.find((p) => p.name === "token")?.sample, "[REDACTED]");

      const login = discovered.endpoints.find((e) => e.pathTemplate === "/api/login");
      assert.ok(login);
      assert.equal(login.method, "POST");
      assert.deepEqual(login.requestBodyShape?.fields, {
        age: { type: "number" },
        password: { type: "string" },
        username: { type: "string" },
      });

      const graphql = discovered.endpoints.find((e) => e.pathTemplate === "/api/graphql");
      assert.deepEqual(graphql?.graphqlOperations, ["GetViewer"]);

      const serialized = JSON.stringify(discovered);
      for (const secret of ["ada-secret-user", "hunter2-secret", "secret-token-value"]) {
        assert.ok(!serialized.includes(secret), `discover_api leaked ${secret}`);
      }

      const withStatic = await driver.callJson<DiscoveredApi>("discover_api", { includeStatic: true });
      assert.ok(withStatic.totalEndpoints > discovered.totalEndpoints, "includeStatic admits the document too");

      assert.match(await driver.callExpectingError("discover_api", { tabId: "deadbeef" }), /Unknown tabId/);
    }
  );

  await t.test("export_request renders curl/fetch/httpie; replay_request resends in-page with overrides", async () => {
    await navigateToInsightApi();
    const loginEntry = (await traffic("/api/login")).find((e) => e.method === "POST");
    assert.ok(loginEntry, "the login POST is in the traffic log");
    const usersEntry = (await traffic("/api/users/1")).find((e) => e.method === "GET");
    assert.ok(usersEntry);

    const curl =
      (await driver.callTool("export_request", { id: loginEntry.id, format: "curl" })).content[0]?.text ?? "";
    assert.match(curl, /curl -X 'POST'/, curl);
    assert.match(curl, /-H 'content-type: application\/json'/, curl);
    assert.ok(curl.includes(`'{"username":"ada-secret-user","password":"hunter2-secret","age":36}'`), curl);
    assert.ok(!curl.includes("content-length"), curl);

    const fetchSnippet =
      (await driver.callTool("export_request", { id: loginEntry.id, format: "fetch" })).content[0]?.text ?? "";
    assert.match(fetchSnippet, /await fetch\(/, fetchSnippet);
    assert.match(fetchSnippet, /"content-type": "application\/json"/, fetchSnippet);

    const httpie =
      (await driver.callTool("export_request", { id: loginEntry.id, format: "httpie" })).content[0]?.text ?? "";
    assert.match(httpie, /^http --raw=/, httpie);
    assert.match(httpie, /'POST'/, httpie);
    assert.ok(!httpie.includes(" POST "), `httpie method must be quoted, got: ${httpie}`);

    const getCurl =
      (await driver.callTool("export_request", { id: usersEntry.id, format: "curl" })).content[0]?.text ?? "";
    assert.match(getCurl, /curl -X 'GET'/, getCurl);
    assert.ok(!getCurl.includes("--data-raw"), getCurl);

    assert.match(
      await driver.callExpectingError("export_request", { id: 999999, format: "curl" }),
      /Unknown traffic id/
    );

    // A replay invalidates snapshot refs like any other mutation.
    const staleRef = findRef(await snapshot(), "Insight API");
    const replayedGet = await driver.callJson<ReplayResult>("replay_request", { id: usersEntry.id });
    assert.equal(replayedGet.status, 200);
    assert.match(replayedGet.mimeType ?? "", /application\/json/);
    assert.ok(replayedGet.body?.includes('"id":"1"'), replayedGet.body);
    assert.ok(replayedGet.trafficId > usersEntry.id, `new traffic id expected, got ${replayedGet.trafficId}`);
    assert.ok(replayedGet.sizeBytes > 0);
    const replayTraffic = await eventually(
      async () => (await traffic("/api/users/1")).find((e) => e.id === replayedGet.trafficId),
      "the replayed request to appear in the traffic log"
    );
    assert.equal(replayTraffic.status, 200);
    assert.match(await driver.callExpectingError("click_ref", { ref: staleRef }), /stale/i);

    // Body + header overrides against the echo endpoint, addressed by a
    // relative URL (resolved against the page, guard-checked as absolute).
    const echoed = await driver.callJson<ReplayResult>("replay_request", {
      id: loginEntry.id,
      url: "/api/echo",
      headers: { "x-replay-flag": "yes", "content-type": "application/json" },
      body: JSON.stringify({ username: "bob-replay", password: "replay-pass", age: 41 }),
    });
    assert.equal(echoed.status, 200);
    const echoedBody = JSON.parse(echoed.body ?? "null") as {
      customHeader: string | null;
      body: { username?: string; age?: number; password?: string };
    };
    assert.equal(echoedBody.customHeader, "yes");
    assert.equal(echoedBody.body.username, "bob-replay");
    assert.equal(echoedBody.body.age, 41);
    assert.equal(echoedBody.body.password, "replay-pass", "the full override body reached the echo endpoint");

    // A replay to a >MAX_URL_BYTES URL: its captured entry stores the
    // truncated URL, so (a) the replay's own traffic id must still be
    // correlated (comparing captured forms), and (b) replaying THAT entry
    // without a url override is refused instead of sending the corrupted
    // truncated URL.
    const longUrl = `/api/echo?pad=${"x".repeat(5000)}`;
    const longReplay = await driver.callJson<ReplayResult>("replay_request", {
      id: loginEntry.id,
      url: longUrl,
    });
    assert.equal(longReplay.status, 200);
    assert.ok(longReplay.trafficId > 0, `long-URL replay correlated to traffic id ${longReplay.trafficId}`);
    const longEntry = await eventually(
      async () => (await traffic("/api/echo?pad=")).find((e) => e.id === longReplay.trafficId),
      "the long-URL replay entry in the traffic log"
    );
    assert.equal(longEntry.urlTruncated, true);
    assert.match(await driver.callExpectingError("replay_request", { id: longEntry.id }), /captured URL was truncated/);
    const longAgain = await driver.callJson<ReplayResult>("replay_request", { id: longEntry.id, url: longUrl });
    assert.equal(longAgain.status, 200);
    assert.ok(longAgain.trafficId > longEntry.id, `explicit-url replay correlated, got ${longAgain.trafficId}`);

    // GET with a body is a page-context impossibility, said plainly.
    assert.match(
      await driver.callExpectingError("replay_request", { id: usersEntry.id, body: "{}" }),
      /cannot carry a body/
    );
    // Host override is refused before anything is sent.
    assert.match(
      await driver.callExpectingError("replay_request", { id: usersEntry.id, headers: { Host: "evil.example" } }),
      /Host/
    );
    assert.match(await driver.callExpectingError("replay_request", { id: 999999 }), /Unknown traffic id/);
  });

  await t.test("replay_request does not use a page-patched window.fetch", async () => {
    await driver.callTool("navigate", { url: url("fetch-tamper"), waitUntil: "load" });
    await driver.callTool("wait_for_text", { text: "tamper:done", timeoutMs: 10000 });
    await eventually(
      async () => (harness.fixtureRequestCount("/patched-fetch-hit") === 1 ? true : undefined),
      "the page's own patched fetch to beacon once"
    );
    const entry = (await traffic("/api/echo")).find((e) => e.method === "GET" && e.status === 200);
    assert.ok(entry, "the tamper page's echo fetch is in the traffic log");
    const replayed = await driver.callJson<ReplayResult>("replay_request", { id: entry.id });
    assert.equal(replayed.status, 200);
    // Synchronous evidence, no network-timing window: the patched fetch
    // increments a DOM counter synchronously when called (the page's own
    // fetch made it 1). A replay through the patched fetch would have
    // incremented it again BEFORE returning — read it back now.
    const pageText = (await driver.callTool("extract_text")).content[0]?.text ?? "";
    assert.ok(pageText.includes("patched:1"), `the replay bypassed the patched fetch: ${pageText}`);
    assert.ok(!pageText.includes("patched:2"), `the replay must not use window.fetch: ${pageText}`);
    assert.equal(
      harness.fixtureRequestCount("/patched-fetch-hit"),
      1,
      "replay must not go through the page-patched window.fetch"
    );
  });

  await t.test(
    "audit_page flags the weak fixture and clears the hardened one (cookie values never appear)",
    async () => {
      await driver.callTool("clear_traffic");
      await driver.callTool("navigate", { url: url("audit-weak"), waitUntil: "load" });
      const weak = await eventually(async () => {
        const result = await driver.callJson<AuditResult>("audit_page");
        return auditIds(result).includes("cookie-missing-secure") ? result : undefined;
      }, "the weak page's cookie findings to be recorded");
      const weakIds = auditIds(weak);
      for (const id of [
        "insecure-document",
        "csp-unsafe-inline",
        "csp-unsafe-eval",
        "csp-wildcard-source",
        "x-content-type-options-missing",
        "frame-protection-missing",
        "referrer-policy-missing",
        "permissions-policy-missing",
        "cors-wildcard-with-credentials",
        "cookie-missing-httponly",
        "cookie-missing-samesite",
        "password-form-insecure-action",
        "third-party-scripts",
        "missing-subresource-integrity",
        "server-version-disclosure",
        "x-powered-by-version-disclosure",
      ]) {
        assert.ok(weakIds.includes(id), `expected ${id} in ${weakIds.join(",")}`);
      }
      assert.ok(!weakIds.includes("csp-missing"), "the weak page does send a CSP, just a permissive one");
      const weakCookie = weak.cookies.find((c) => c.name === "weakid");
      assert.deepEqual(weakCookie?.flags, { secure: false, httpOnly: false, sameSite: null });
      assert.equal(weak.forms[0]?.hasPasswordField, true);
      assert.equal(weak.forms[0]?.insecure, true);
      assert.ok(
        weak.thirdParties.some((d) => d.domain === "localhost"),
        JSON.stringify(weak.thirdParties)
      );
      assert.ok(!JSON.stringify(weak).includes(FIXTURE_WEAK_COOKIE_SECRET), "the weak cookie value must never appear");

      await driver.callTool("clear_traffic");
      await driver.callTool("navigate", { url: url("audit-hardened"), waitUntil: "load" });
      const hardened = await eventually(async () => {
        const result = await driver.callJson<AuditResult>("audit_page");
        return result.cookies.some((c) => c.name === "sid") ? result : undefined;
      }, "the hardened page's cookie metadata to be recorded");
      const hardenedIds = auditIds(hardened);
      for (const id of [
        "csp-missing",
        "csp-unsafe-inline",
        "csp-unsafe-eval",
        "csp-wildcard-source",
        "x-content-type-options-missing",
        "x-content-type-options-invalid",
        "frame-protection-missing",
        "referrer-policy-missing",
        "permissions-policy-missing",
        "cors-wildcard-with-credentials",
        "cookie-missing-secure",
        "cookie-missing-httponly",
        "cookie-missing-samesite",
        "password-form-insecure-action",
        "password-field-on-insecure-page",
        "third-party-scripts",
        "missing-subresource-integrity",
        "server-version-disclosure",
        "server-header-disclosure",
        "x-powered-by-version-disclosure",
        "x-powered-by-header-disclosure",
      ]) {
        assert.ok(!hardenedIds.includes(id), `hardened page must not report ${id}: ${hardenedIds.join(",")}`);
      }
      assert.deepEqual(hardened.headers.missing, []);
      // The fixture server is plaintext HTTP, so this one finding remains.
      assert.deepEqual(hardenedIds, ["insecure-document"]);
      assert.ok(hardened.score > weak.score, `hardened ${hardened.score} should beat weak ${weak.score}`);
      const sid = hardened.cookies.find((c) => c.name === "sid");
      assert.deepEqual(sid?.flags, { secure: true, httpOnly: true, sameSite: "Lax" });
      assert.deepEqual(sid?.issues, []);
      assert.ok(!JSON.stringify(hardened).includes(FIXTURE_HARDENED_COOKIE_SECRET));

      assert.match(await driver.callExpectingError("audit_page", { tabId: "deadbeef" }), /Unknown tabId/);
    }
  );

  await t.test("audit_page scores the main document's headers after a pushState, not the iframe's", async () => {
    await driver.callTool("clear_traffic");
    await driver.callTool("navigate", { url: url("audit-frame-main"), waitUntil: "load" });
    // The fixture pushStates to /audit-frame-main-spa on DOMContentLoaded,
    // so no document entry URL equals page.url() at audit time.
    const result = await eventually(async () => {
      const audited = await driver.callJson<AuditResult>("audit_page");
      return audited.url.endsWith("/audit-frame-main-spa") ? audited : undefined;
    }, "the pushState to land before auditing");
    assert.equal(result.headers.present["x-frame-options"], "DENY", "main document headers, not the iframe's");
    assert.deepEqual(result.headers.missing, []);
    const ids = auditIds(result);
    for (const id of ["csp-missing", "frame-protection-missing", "x-content-type-options-missing"]) {
      assert.ok(!ids.includes(id), `main-page audit must not report ${id}: ${ids.join(",")}`);
    }
  });

  await t.test("performance_metrics populates navigation timing and ranks the slow resource first", async () => {
    await driver.callTool("navigate", { url: url("perf"), waitUntil: "load" });
    const perf = await eventually(async () => {
      const result = await driver.callJson<PerfResult>("performance_metrics");
      return result.resources.slowest.some((r) => r.url.includes("/slow-resource")) ? result : undefined;
    }, "the slow stylesheet to appear in performance resources");
    assert.equal(perf.url, url("perf"));
    assert.equal(typeof perf.navigation.ttfbMs, "number");
    assert.ok((perf.navigation.ttfbMs ?? -1) > 0);
    assert.equal(typeof perf.navigation.domContentLoadedMs, "number");
    assert.equal(typeof perf.navigation.loadMs, "number");
    assert.equal(perf.navigation.type, "navigate");
    assert.ok(perf.resources.count >= 2, JSON.stringify(perf.resources));
    assert.match(perf.resources.slowest[0]?.url ?? "", /slow-resource/);
    assert.ok((perf.resources.slowest[0]?.durationMs ?? 0) >= 500, "the 700ms server delay dominates its duration");
    assert.ok(Object.keys(perf.resources.byType).length >= 1);
    assert.equal(typeof perf.longTasks.count, "number");
    for (const rating of Object.values(perf.ratings)) {
      assert.ok(rating === null || ["good", "needs-improvement", "poor"].includes(rating), String(rating));
    }
    assert.match(await driver.callExpectingError("performance_metrics", { tabId: "deadbeef" }), /Unknown tabId/);
  });

  await t.test("snapshot diff: only the change, a working new ref, and the full-snapshot fallbacks", async () => {
    await driver.callTool("navigate", { url: url("diff"), waitUntil: "load" });
    const fullBefore = await snapshot();
    assert.ok(fullBefore.includes("Stable item 15"), fullBefore);

    await driver.callTool("click", { selector: "#add" });
    const diff = await snapshot({ diff: true });
    // Playwright also moves its [active] marker to the clicked button, so
    // the exact added/removed counts include that churn — what matters is
    // that the new element appears as an added line carrying a live ref.
    assert.match(diff, /^\[snapshot diff: \d+ added, \d+ removed;/, diff);
    assert.match(diff, /All refs in the new snapshot are valid, including refs on lines not shown\./, diff);
    assert.ok(
      diff.split("\n").some((line) => line.startsWith("+") && line.includes("Added button") && /\[ref=/.test(line)),
      diff
    );
    assert.ok(!diff.includes("Stable item 15"), `unchanged content stays out of the diff:\n${diff}`);

    const fullAfter = await snapshot();
    assert.ok(
      diff.length < fullAfter.length / 2,
      `diff (${diff.length} chars) should be much smaller than the full snapshot (${fullAfter.length}):\n${diff}`
    );
    const addedRef = findRef(diff, "Added button");
    await driver.callTool("click_ref", { ref: addedRef });
    await eventually(async () => {
      const tabs = await driver.callJson<{ title: string; active: boolean }[]>("list_tabs");
      return tabs.find((tab) => tab.active)?.title === "added-clicked" ? true : undefined;
    }, "the diff-issued ref to click the added button");

    // No change since the last snapshot: header-only diff.
    await snapshot();
    const noChange = await snapshot({ diff: true });
    assert.match(noChange, /\[snapshot diff: 0 added, 0 removed;/, noChange);

    // URL change falls back to the full snapshot.
    await driver.callTool("navigate", { url: url("") });
    const afterNav = await snapshot({ diff: true });
    assert.ok(!afterNav.startsWith("[snapshot diff:"), afterNav);
    assert.ok(afterNav.includes(FIXTURE_MARKER), afterNav);

    // A fresh tab has no previous snapshot: full again.
    const fresh = await driver.callJson<{ tabId: string }>("new_tab", { url: url("diff") });
    const firstOnTab = await snapshot({ diff: true });
    assert.ok(!firstOnTab.startsWith("[snapshot diff:"), firstOnTab);
    assert.ok(firstOnTab.includes("Stable item 15"), firstOnTab);
    await driver.callTool("close_tab", { tabId: fresh.tabId });

    assert.match(await driver.callExpectingError("snapshot", { diff: "yes" }), /diff/);
  });

  await t.test(
    "the audit-site prompt chains the insight tools and analyze-site-traffic mentions the new ones",
    async () => {
      const prompts = await driver.listPrompts();
      const names = prompts.map((p) => p.name);
      assert.ok(names.includes("audit-site"), names.join(","));

      const audit = await driver.getPrompt("audit-site", { url: url("audit-hardened") });
      const auditText = audit.messages[0]?.content.text ?? "";
      for (const tool of ["analyze_traffic", "audit_page", "performance_metrics", "discover_api"]) {
        assert.ok(auditText.includes(`\`${tool}\``), `audit prompt should name ${tool}:\n${auditText}`);
      }
      assert.match(auditText, /prioritized/);
      assert.match(auditText, /untrusted/);

      const analyze = await driver.getPrompt("analyze-site-traffic", { url: url("") });
      const analyzeText = analyze.messages[0]?.content.text ?? "";
      assert.match(analyzeText, /discover_api/);
      assert.match(analyzeText, /export_har/);
    }
  );
});
