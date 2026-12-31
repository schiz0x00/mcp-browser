// End-to-end coverage of the tools that go beyond navigate/snapshot/tabs:
// refs inside iframes, popups, downloads, uploads, markdown extraction,
// evaluate (and its timeout recovery) and the cookie gate on captured
// traffic. Both ALLOW_* gates are on here; cookie-gate.test.ts covers off.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_COOKIE_SECRET, FIXTURE_DOWNLOAD_BODY } from "./harness";
import { connect, eventually, type Driver } from "./mcp-client";

interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

function findRef(snapshotText: string, label: string, occurrence = 0): string {
  const lines = snapshotText.split("\n").filter((l) => l.includes(label));
  assert.ok(lines[occurrence], `expected occurrence ${occurrence} of ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(lines[occurrence]);
  assert.ok(m, `expected a [ref=...] on line: ${lines[occurrence]}`);
  return m[1];
}

async function snapshot(driver: Driver): Promise<string> {
  return (await driver.callTool("snapshot")).content[0]?.text ?? "";
}

async function activeTitle(driver: Driver): Promise<string> {
  const tabs = await driver.callJson<TabInfo[]>("list_tabs");
  return tabs.find((tab) => tab.active)?.title ?? "";
}

test("mcp-browser e2e: features", async (t) => {
  const harness = await startHarness({
    env: { ALLOW_EVALUATE: "true", ALLOW_COOKIES: "true", EVAL_TIMEOUT_MS: "2000", MAX_TABS: "3" },
  });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;

  await t.test("gated tools are listed once their flags are on", async () => {
    const names = await driver.listToolNames();
    for (const gated of [
      "evaluate",
      "set_cookies",
      "get_cookies",
      "save_state",
      "load_state",
      "get_storage",
      "set_storage",
    ]) {
      assert.ok(names.includes(gated), `${gated} should be listed`);
    }
    // Profiles additionally need PROFILE_DIR, which this harness leaves
    // unset — so they stay unregistered even with ALLOW_COOKIES on.
    for (const profileTool of ["save_profile", "load_profile", "list_profiles", "delete_profile"]) {
      assert.ok(!names.includes(profileTool), `${profileTool} must not be listed without PROFILE_DIR`);
    }
    assert.equal(names.length, 62);
    // The read-only list is maintained by hand next to the registrations.
    // (Imported here, not at the top: it loads config, which the harness
    // must set up first.)
    const { READ_ONLY_TOOLS } = await import("../tools.js");
    for (const name of READ_ONLY_TOOLS) {
      // list_profiles is read-only but PROFILE_DIR-gated, so it is the one
      // read-only name this harness (no PROFILE_DIR) does not register.
      if (name === "list_profiles") continue;
      assert.ok(names.includes(name), `READ_ONLY_TOOLS names an unknown tool: ${name}`);
    }
  });

  await t.test("a ref resolves to its exact element: same-named siblings and iframe content", async () => {
    await driver.callTool("navigate", { url: url("frames"), waitUntil: "load" });
    let snap = await snapshot(driver);
    await driver.callTool("click_ref", { ref: findRef(snap, 'button "Go"', 1) });
    assert.equal(await activeTitle(driver), "second-clicked");

    snap = await snapshot(driver);
    await driver.callTool("click_ref", { ref: findRef(snap, 'button "Go"', 0) });
    assert.equal(await activeTitle(driver), "first-clicked");

    snap = await snapshot(driver);
    const innerRef = findRef(snap, 'button "Inner"');
    assert.match(innerRef, /^f\d+e\d+$/, "iframe refs carry a frame prefix");
    await driver.callTool("click_ref", { ref: innerRef });
    assert.equal(await activeTitle(driver), "inner-clicked");
  });

  await t.test("an iframe-only navigation invalidates refs issued into the old iframe document", async () => {
    await driver.callTool("navigate", { url: url("frames-swap"), waitUntil: "load" });
    await driver.callTool("clear_traffic");
    const snap = await snapshot(driver);
    const innerRef = findRef(snap, 'button "Inner"');
    // Arm the swap with a direct fixture fetch (no mutating tool call,
    // which would itself invalidate the ref). Then wait (read-only calls
    // only, so the snapshot is not otherwise invalidated) until the new
    // document's request is in the traffic log, then the old ref must be
    // stale — never silently resolved into the new document.
    await fetch(url("__arm-frames-swap"));
    await eventually(async () => {
      const traffic = await driver.callJson<{ requests: { url: string }[] }>("get_traffic", {
        urlContains: "/article",
      });
      return traffic.requests.length > 0 ? true : undefined;
    }, "the swapped-in iframe document to load");
    assert.match(await driver.callExpectingError("click_ref", { ref: innerRef }), /stale/i);
  });

  await t.test("a ref that was never issued is rejected, and cannot smuggle selector syntax", async () => {
    await driver.callTool("navigate", { url: url("frames") });
    await snapshot(driver);
    assert.match(await driver.callExpectingError("click_ref", { ref: "e999" }), /Unknown ref/);
    assert.match(await driver.callExpectingError("click_ref", { ref: "e1 >> css=button" }), /Unknown ref/);
  });

  await t.test("type and press_key drive a real input", async () => {
    await driver.callTool("navigate", { url: url("") });
    const ref = findRef(await snapshot(driver), 'textbox "Username"');
    await driver.callTool("type", { ref, text: "ada" });
    await driver.callTool("press_key", { key: "!" });
    const value = await driver.callJson<{ result: string }>("evaluate", {
      script: "document.getElementById('username').value",
    });
    assert.equal(value.result, "ada!");
  });

  await t.test("extract_markdown returns content without script or style source", async () => {
    await driver.callTool("navigate", { url: url("article") });
    const md = (await driver.callTool("extract_markdown")).content[0]?.text ?? "";
    assert.match(md, /# Article heading/);
    assert.match(md, /\[linked\]\(\/target\)/);
    assert.ok(!/SCRIPT_MARKER|STYLE_MARKER|NOSCRIPT_MARKER/.test(md), md);
  });

  await t.test("evaluate returns values; a hung script times out and the tab recovers in place", async () => {
    await driver.callTool("navigate", { url: url("") });
    assert.deepEqual(await driver.callJson("evaluate", { script: "({ a: 1 + 1 })" }), { result: { a: 2 } });
    // An undefined result keeps its key, as null — never a bare `{}`.
    assert.deepEqual(await driver.callJson("evaluate", { script: "undefined" }), { result: null });
    // A script whose *result* is the string "timeout" is not a timeout.
    assert.deepEqual(await driver.callJson("evaluate", { script: "'timeout'" }), { result: "timeout" });
    // BigInt and cyclic results serialize instead of throwing in
    // JSON.stringify (Playwright reconstructs both natively).
    assert.deepEqual(await driver.callJson("evaluate", { script: "10n" }), { result: "10" });
    const cyclic = await driver.callJson<{ result: { self: string } }>("evaluate", {
      script: "(() => { const o = { name: 'root' }; o.self = o; return o; })()",
    });
    assert.equal(cyclic.result.self, "[Circular]");

    // Per-tab state that recreation must re-apply to the fresh page:
    // emulation (viewport + dark scheme), offline network conditions, a
    // session-wide mock rule, and the dialog policy — all checked below.
    // Reset it in t.after as well as inline below, so a mid-subtest
    // assertion failure cannot leak offline/mock/dialog state into the
    // next subtest (which would cascade into misleading timeouts).
    t.after(async () => {
      await driver.callJson("remove_request_rule", {}).catch(() => {});
      await driver.callJson("set_network_conditions", { preset: "none" }).catch(() => {});
      await driver.callJson("set_dialog_handler", { action: "dismiss" }).catch(() => {});
      await driver.callJson("emulate", { reset: true }).catch(() => {});
    });
    await driver.callJson("emulate", { viewport: { width: 500, height: 300 }, colorScheme: "dark" });
    await driver.callJson("set_network_conditions", { preset: "offline" });
    const rule = await driver.callJson<{ id: string }>("add_request_rule", {
      urlPattern: "**/api/item",
      action: "mock",
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ mocked: true }),
      headers: { "access-control-allow-origin": "*" },
    });
    await driver.callJson("set_dialog_handler", { action: "accept" });

    const before = await driver.callJson<TabInfo[]>("list_tabs");
    const err = await driver.callExpectingError("evaluate", { script: "new Promise(() => {})" });
    assert.match(err, /timed out after 2000ms/);

    const after = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(after.length, before.length, "recovery must not leave a ghost tab behind");
    assert.equal(after[0].tabId, before[0].tabId, "the tab keeps its id");
    assert.equal(after[0].url, "about:blank");

    // The per-tab state set before the wedge is still in force on the
    // recreated page: viewport + dark scheme read back, the dialog policy
    // accepts, the mock rule serves locally, and unmocked fetches fail
    // offline.
    assert.deepEqual(await driver.callJson("evaluate", { script: "window.innerWidth" }), { result: 500 });
    assert.deepEqual(
      await driver.callJson("evaluate", { script: "matchMedia('(prefers-color-scheme: dark)').matches" }),
      {
        result: true,
      }
    );
    assert.deepEqual(await driver.callJson("evaluate", { script: "confirm('proceed?')" }), { result: true });
    const mocked = await driver.callJson<{ result: string }>("evaluate", {
      script: `fetch('${url("api/item")}').then((r) => r.text()).catch(() => 'fetch-failed')`,
    });
    assert.match(mocked.result, /mocked/);
    const unmocked = await driver.callJson<{ result: string }>("evaluate", {
      script: `fetch('${url("style.css")}').then(() => 'ok').catch(() => 'failed')`,
    });
    assert.equal(unmocked.result, "failed", "offline conditions survived recreation");
    // Clean up the surviving state so later subtests start neutral.
    await driver.callJson("remove_request_rule", { id: rule.id });
    await driver.callJson("set_network_conditions", { preset: "none" });
    await driver.callJson("set_dialog_handler", { action: "dismiss" });
    await driver.callJson("emulate", { reset: true });

    // The recovered tab is fully usable, and its traffic is recorded once.
    await driver.callTool("clear_traffic");
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    const traffic = await driver.callJson<{ requests: { url: string }[] }>("get_traffic");
    const docs = traffic.requests.filter((r) => r.url === url(""));
    assert.equal(docs.length, 1, `expected one document request, got ${JSON.stringify(traffic.requests)}`);
  });

  await t.test("closing a tab mid-evaluate rejects bounded and never resurrects it", async () => {
    const tabA = (await driver.callJson<TabInfo[]>("list_tabs"))[0];
    const tabB = await driver.callJson<{ tabId: string }>("new_tab", { url: url("") });
    // Wedge tab B with a hung evaluate (its timeout-recovery would
    // otherwise recreate the page), then close the tab underneath it.
    // The script beacons SYNCHRONOUSLY (a sync XHR the busy main thread
    // cannot postpone) before hanging, so the fixture hit counter is
    // server-side proof the evaluate is genuinely in flight — closing
    // before that could let close_tab win the race and reject the call
    // for a never-started reason instead.
    let settled = false;
    const hung = driver
      .callTool("evaluate", {
        script:
          "(()=>{const x=new XMLHttpRequest();x.open('GET','/evaluate-started',false);x.send();return new Promise(()=>{})})()",
      })
      .then(() => {
        settled = true;
        return "fulfilled";
      })
      .catch(() => {
        settled = true;
        return "rejected";
      });
    await eventually(
      async () => (harness.fixtureRequestCount("/evaluate-started") > 0 ? true : undefined),
      "the hung evaluate to have started (fixture beacon)"
    );
    await driver.callTool("close_tab", { tabId: tabB.tabId });
    const outcome = await Promise.race([
      hung,
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 15000)),
    ]);
    assert.equal(settled, true, "the evaluate call settled after its tab closed");
    assert.equal(outcome, "rejected", `expected a bounded rejection, got: ${outcome}`);
    const tabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.ok(
      !tabs.some((tab) => tab.tabId === tabB.tabId),
      "the closed tab never reappears (no ghost from recreation)"
    );
    // A mutation on the surviving tab still works.
    await driver.callTool("switch_tab", { tabId: tabA.tabId });
    assert.equal((await driver.callJson<{ status: number }>("navigate", { url: url("") })).status, 200);
  });

  await t.test("popups become tabs without stealing focus; self-closing ones disappear; MAX_TABS holds", async () => {
    await driver.callTool("navigate", { url: url("popup") });
    const opener = (await driver.callJson<TabInfo[]>("list_tabs"))[0];

    await driver.callTool("click", { selector: "#open" });
    const withPopup = await eventually(async () => {
      const tabs = await driver.callJson<TabInfo[]>("list_tabs");
      return tabs.length === 2 && tabs.some((tab) => tab.url === url("")) && tabs;
    }, "the popup to appear in list_tabs");
    assert.equal(withPopup.find((tab) => tab.active)?.tabId, opener.tabId, "the opener stays active");

    await driver.callTool("click", { selector: "#open-closer" });
    await eventually(async () => {
      const tabs = await driver.callJson<TabInfo[]>("list_tabs");
      return tabs.some((tab) => tab.url.endsWith("/closer"));
    }, "the self-closing popup to be listed");
    await driver.callTool("click", { selector: "#close-closer" }); // the popup now closes itself
    await eventually(async () => {
      const tabs = await driver.callJson<TabInfo[]>("list_tabs");
      return tabs.length === 2 && !tabs.some((tab) => tab.url.endsWith("/closer"));
    }, "the self-closing popup to be dropped");

    // MAX_TABS=3: one more tab fits, the next is refused.
    const third = await driver.callJson<{ tabId: string }>("new_tab");
    assert.match(await driver.callExpectingError("new_tab"), /MAX_TABS \(3\)/);
    await driver.callTool("close_tab", { tabId: third.tabId });
    for (const tab of withPopup) {
      if (tab.tabId !== opener.tabId) await driver.callTool("close_tab", { tabId: tab.tabId });
    }
    assert.equal((await driver.callJson<TabInfo[]>("list_tabs")).length, 1);
  });

  await t.test("download_file returns the file a page click downloaded", async () => {
    await driver.callTool("navigate", { url: url("download") });
    assert.match(await driver.callExpectingError("download_file"), /No downloads recorded/);
    await driver.callTool("click", { selector: "#dl" });
    // ONE immediate call (no poll-retry): download_file's own registration
    // grace + pending-save wait must return the finished file by itself.
    const file = await driver.callJson<{ filename: string; sizeBytes: number; contentBase64: string }>("download_file");
    assert.equal(file.filename, "report.txt");
    assert.equal(Buffer.from(file.contentBase64, "base64").toString("utf8"), FIXTURE_DOWNLOAD_BODY);
    assert.equal(file.sizeBytes, Buffer.byteLength(FIXTURE_DOWNLOAD_BODY));

    // A later download that fails is what download_file reports — not the
    // good file from before it. Single call again: its pending-save wait
    // covers the failure landing.
    await driver.callTool("click", { selector: "#broken" });
    const failed = await driver.callJson<{ filename: string; error?: string }>("download_file");
    assert.match(failed.error ?? "", /failed or was cancelled/);
    assert.ok(!("contentBase64" in failed));
  });

  await t.test('replay_request: body:"" drops a captured body on GET; omitting body refuses it', async () => {
    await driver.callTool("navigate", { url: url("api-data"), waitUntil: "load" });
    // Capture a POST with a body, then replay it AS a GET: the captured
    // body would ride along (fetch cannot send it), which must refuse —
    // unless body:"" explicitly drops it.
    await driver.callJson("evaluate", {
      script: "fetch('/api/echo', { method: 'POST', body: 'captured-body' }).then((r) => r.status)",
    });
    const traffic = await driver.callJson<{ requests: { id: number; method: string; postData?: string }[] }>(
      "get_traffic",
      { urlContains: "/api/echo" }
    );
    const entry = traffic.requests.find((r) => r.method === "POST" && r.postData === "captured-body");
    assert.ok(entry, JSON.stringify(traffic.requests));
    assert.match(
      await driver.callExpectingError("replay_request", { id: entry.id, method: "GET" }),
      /cannot carry a body.*body: ""|drop.*captured body/,
      "replaying the captured body on GET is refused"
    );
    const replayed = await driver.callJson<{ status: number }>("replay_request", {
      id: entry.id,
      method: "GET",
      body: "",
    });
    assert.equal(replayed.status, 200, "an explicit empty body drops the captured one and replays");
  });

  await t.test("cookies round-trip through set_cookies, save_state and load_state", async () => {
    await driver.callTool("set_cookies", {
      cookies: [{ name: "pref", value: "dark", domain: "127.0.0.1", httpOnly: true, sameSite: "Lax" }],
    });
    const cookies = await driver.callJson<{ name: string; value: string; httpOnly: boolean }[]>("get_cookies");
    const pref = cookies.find((c) => c.name === "pref");
    assert.equal(pref?.value, "dark");
    assert.equal(pref?.httpOnly, true);

    // Restore into a *different* session (its own browser context, no
    // cookies yet) — the only way to see load_state actually do something.
    const state = (await driver.callTool("save_state")).content[0]?.text ?? "";
    const other = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
    try {
      assert.deepEqual(await other.callJson("get_cookies"), [], "sessions do not share cookies");
      const loaded = await other.callJson<{ ok: boolean; cookies: number }>("load_state", { state });
      assert.equal(loaded.ok, true);
      const restored = await other.callJson<{ name: string; value: string; httpOnly: boolean }[]>("get_cookies");
      const restoredPref = restored.find((c) => c.name === "pref");
      assert.equal(restoredPref?.value, "dark");
      assert.equal(restoredPref?.httpOnly, true);
    } finally {
      await other.close();
    }
    // A failed restore must leave prior state untouched (validation runs
    // before the clear): seed a localStorage entry, then prove cookies
    // AND storage survive every failing load below.
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    await driver.callJson("set_storage", { kind: "local", entries: { keep: "me" } });
    const assertStateSurvived = async (what: string): Promise<void> => {
      const nowCookies = await driver.callJson<{ name: string; value: string }[]>("get_cookies");
      assert.equal(nowCookies.find((c) => c.name === "pref")?.value, "dark", `pref cookie survives ${what}`);
      const storage = await driver.callJson<{ entries: Record<string, string> }>("get_storage", {
        kind: "local",
        key: "keep",
      });
      assert.deepEqual(storage.entries, { keep: "me" }, `localStorage survives ${what}`);
    };
    assert.match(await driver.callExpectingError("load_state", { state: "[]" }), /storage-state/);
    await assertStateSurvived("a wrong-shape load_state");
    assert.match(await driver.callExpectingError("load_state", { state: "{nope" }), /not valid JSON/);
    await assertStateSurvived("a corrupt-JSON load_state");
    assert.match(await driver.callExpectingError("load_state", { state: '{"cookies":5}' }), /storage-state/);
    await assertStateSurvived("a wrong-shape load_state");
    assert.match(
      await driver.callExpectingError("load_state", {
        state: '{"origins":[{"origin":"file:///etc","localStorage":[]}]}',
      }),
      /not an http\(s\) origin|storage-state/
    );
    await assertStateSurvived("a file-origin load_state");
  });

  await t.test("with ALLOW_COOKIES on, set-cookie headers are visible in captured traffic", async () => {
    await driver.callTool("navigate", { url: url("set-cookie"), waitUntil: "load" });
    // Response headers are recorded asynchronously after the response arrives.
    await eventually(
      async () => ((await driver.callTool("get_traffic")).content[0]?.text ?? "").includes(FIXTURE_COOKIE_SECRET),
      "the set-cookie value to appear in the traffic log"
    );
  });

  await t.test("pdf renders the page", async () => {
    await driver.callTool("navigate", { url: url("article") });
    const pdf = await driver.callJson<{ format: string; sizeBytes: number; contentBase64: string }>("pdf", {
      format: "A4",
    });
    assert.equal(pdf.format, "A4");
    const bytes = Buffer.from(pdf.contentBase64, "base64");
    assert.equal(pdf.sizeBytes, bytes.length);
    assert.match(bytes.subarray(-32).toString("latin1"), /%%EOF\s*$/);
    assert.equal(Buffer.from(pdf.contentBase64, "base64").subarray(0, 5).toString("latin1"), "%PDF-");
  });
});
