// The interaction tools, each against a real control: upload, select_option,
// hover_ref, drag, type (clear / pressEnter), the wait_* tools, history
// navigation, and ref-scoped reads. The fixture's controls report what
// happened to them through document.title, which list_tabs returns.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_MARKER } from "./harness";
import { connect, eventually, pngSize, type Driver } from "./mcp-client";

interface TabInfo {
  url: string;
  title: string;
  active: boolean;
}

function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return m[1];
}

test("mcp-browser e2e: interaction tools", async (t) => {
  const harness = await startHarness({ env: { MAX_UPLOAD_TOTAL_BYTES: "2048", NAV_TIMEOUT_MS: "6000" } });
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(() => driver.close().catch(() => {}));

  const formUrl = `${harness.fixtureUrl}form`;
  const title = async () => (await driver.callJson<TabInfo[]>("list_tabs")).find((tab) => tab.active)?.title ?? "";
  /** Fresh form page, fresh snapshot, ref of the control labelled `label`. */
  const refOf = async (label: string) => {
    await driver.callTool("navigate", { url: formUrl });
    return findRef((await driver.callTool("snapshot")).content[0]?.text ?? "", label);
  };
  const b64 = (text: string) => Buffer.from(text).toString("base64");

  await t.test("upload puts in-memory files into a file input, within the size cap", async () => {
    const result = await driver.callJson<{ ok: boolean; count: number; totalBytes: number }>("upload", {
      ref: await refOf('"Attachment"'),
      files: [
        { name: "a.txt", contentBase64: b64("hello"), mimeType: "text/plain" },
        { name: "b.bin", contentBase64: b64("12345678") },
      ],
    });
    assert.deepEqual(result, { ok: true, count: 2, totalBytes: 13 });
    assert.equal(await title(), "files:a.txt:5,b.bin:8");

    const tooBig = await driver.callExpectingError("upload", {
      ref: await refOf('"Attachment"'),
      files: [{ name: "big.bin", contentBase64: b64("x".repeat(4096)) }],
    });
    assert.match(tooBig, /MAX_UPLOAD_TOTAL_BYTES \(2048 bytes\)/);
    assert.equal(await title(), "form", "a rejected upload must not reach the page");

    // Exactly at the cap is accepted: the pre-decode estimate must be the
    // exact decoded length (2048 bytes with one `=` of base64 padding),
    // not ceil(len*3/4) which overstates it by the padding.
    const atCap = await driver.callJson<{ ok: boolean; totalBytes: number }>("upload", {
      ref: await refOf('"Attachment"'),
      files: [{ name: "cap.bin", contentBase64: b64("x".repeat(2048)) }],
    });
    assert.deepEqual(atCap, { ok: true, count: 1, totalBytes: 2048 });
    assert.equal(await title(), "files:cap.bin:2048");

    // Garbage is rejected by the schema instead of "uploading" as an empty file.
    const garbage = await driver
      .callExpectingError("upload", { ref: "e1", files: [{ name: "x", contentBase64: "!!! not base64 !!!" }] })
      .catch(String);
    assert.match(garbage, /base64/i);
  });

  await t.test("select_option, hover_ref and drag act on the element behind the ref", async () => {
    const selected = await driver.callJson<{ selected: string[] }>("select_option", {
      ref: await refOf('"Color"'),
      values: ["g"],
    });
    assert.deepEqual(selected.selected, ["g"]);
    assert.equal(await title(), "color:g");

    // Hovering leaves refs usable: hover one control, then act on another
    // from the same snapshot.
    await driver.callTool("navigate", { url: formUrl });
    const hoverSnap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    await driver.callTool("hover_ref", { ref: findRef(hoverSnap, '"Hover me"') });
    assert.equal(await title(), "hovered");
    await driver.callTool("select_option", { ref: findRef(hoverSnap, '"Color"'), values: ["g"] });
    assert.equal(await title(), "color:g");

    await driver.callTool("navigate", { url: formUrl });
    const snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    await driver.callTool("drag", { fromRef: findRef(snap, '"Drag source"'), toRef: findRef(snap, '"Drop target"') });
    assert.equal(await title(), "dropped");

    // An unknown DESTINATION ref fails before any drag starts, so the
    // snapshot survives (like every other ref tool's unknown-ref failure):
    // a ref from the same snapshot still clicks afterwards.
    await driver.callTool("navigate", { url: formUrl });
    const snap2 = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    assert.match(
      await driver.callExpectingError("drag", { fromRef: findRef(snap2, '"Drag source"'), toRef: "e999" }),
      /Unknown ref: e999/
    );
    await driver.callTool("click_ref", { ref: findRef(snap2, '"Hover me"') });
    assert.equal(await title(), "hovered");
  });

  await t.test("type honors clear and pressEnter; without a ref it types at the focus", async () => {
    await driver.callTool("type", { ref: await refOf('"Search"'), text: "new", clear: true, pressEnter: true });
    assert.equal(await title(), "submitted:new");

    // No clear: the existing value ("old") is kept, and the keys land at
    // the caret, which focusing the field puts at the start.
    await driver.callTool("type", { ref: await refOf('"Search"'), text: "er", pressEnter: true });
    assert.equal(await title(), "submitted:erold");

    await driver.callTool("navigate", { url: formUrl });
    await driver.callTool("click", { selector: "#search" });
    await driver.callTool("type", { text: "!" });
    await driver.callTool("press_key", { key: "Enter" });
    assert.equal(await title(), "submitted:old!");
  });

  await t.test("keyboard input stays in the page: browser shortcuts cannot navigate it", async () => {
    await driver.callTool("navigate", { url: formUrl });
    // Ctrl+L would focus the address bar of a desktop browser.
    await driver.callTool("press_key", { key: "Control+L" });
    await driver.callTool("type", { text: "file:///etc/passwd", pressEnter: true });
    await driver.callTool("press_key", { key: "Control+Shift+J" });
    const tabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0].url, formUrl);
    assert.ok(!((await driver.callTool("get_html")).content[0]?.text ?? "").includes("root:"));
  });

  await t.test("wait_for_selector, wait_for_text, wait_for_ref and wait_for_load_state", async () => {
    await driver.callTool("navigate", { url: formUrl });
    assert.match(
      await driver.callExpectingError("wait_for_selector", { selector: "#appeared", timeoutMs: 200 }),
      /Timeout/
    );
    await driver.callTool("click", { selector: "#late" });
    await driver.callTool("wait_for_selector", { selector: "#appeared" });
    await driver.callTool("wait_for_text", { text: "Late content" });
    assert.match(await driver.callExpectingError("wait_for_text", { text: "never there", timeoutMs: 200 }), /Timeout/);

    const snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    await driver.callTool("wait_for_ref", { ref: findRef(snap, '"Hover me"'), state: "visible" });
    // A wait does not mutate the page, so the snapshot is still good.
    await driver.callTool("wait_for_ref", { ref: findRef(snap, "Late content"), state: "attached" });
    assert.deepEqual(await driver.callJson("wait_for_load_state", { state: "load" }), { ok: true });
    assert.deepEqual(await driver.callJson("wait_for_load_state", { state: "domcontentloaded" }), { ok: true });
    assert.deepEqual(await driver.callJson("wait_for_load_state", { state: "networkidle" }), { ok: true });

    // hidden/detached states and the timeout error, on a dedicated page:
    // #shy hides itself (from visible) and #gone removes itself once the
    // fixture is armed — both refs are issued while the elements are
    // present, before the arm.
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}wait-states`, waitUntil: "load" });
    const ws = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    const shyRef = findRef(ws, "shy-text");
    await driver.callTool("wait_for_ref", { ref: shyRef, state: "visible" });
    await fetch(`${harness.fixtureUrl}__arm-wait-states`);
    await driver.callTool("wait_for_ref", { ref: shyRef, state: "hidden" });
    assert.match(
      await driver.callExpectingError("wait_for_ref", { ref: shyRef, state: "visible", timeoutMs: 300 }),
      /Timeout/
    );
    await driver.callTool("wait_for_ref", { ref: findRef(ws, "temporary"), state: "detached" });

    // A load state that never arrives times out by name.
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}never-idle` });
    assert.match(
      await driver.callExpectingError("wait_for_load_state", { state: "networkidle", timeoutMs: 300 }),
      /Timeout/
    );
    assert.deepEqual(await driver.callJson("wait_for_load_state", { state: "domcontentloaded" }), { ok: true });
  });

  await t.test("console_log paginates with since by entry id", async () => {
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}console-twice`, waitUntil: "load" });
    const all = await driver.callJson<{ id: number; text: string }[]>("console_log");
    const first = all.find((e) => e.text === "first-marker");
    const second = all.find((e) => e.text === "second-marker");
    assert.ok(first !== undefined && second !== undefined, JSON.stringify(all));
    const rest = await driver.callJson<{ id: number; text: string }[]>("console_log", { since: first.id });
    assert.deepEqual(
      rest.map((e) => e.text),
      ["second-marker", "third-marker"]
    );
    const none = await driver.callJson<unknown[]>("console_log", { since: rest.at(-1)?.id ?? 0 });
    assert.deepEqual(none, []);
  });

  await t.test("back, forward and reload move through history and report where they landed", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    await driver.callTool("navigate", { url: formUrl });
    const back = await driver.callJson<{ url: string; status: number }>("back");
    assert.equal(back.url, harness.fixtureUrl);
    const forward = await driver.callJson<{ url: string }>("forward");
    assert.equal(forward.url, formUrl);
    const reload = await driver.callJson<{ url: string; status: number }>("reload");
    assert.deepEqual(reload, { ok: true, url: formUrl, status: 200, navigated: true });
    // History navigation invalidates refs like any other navigation.
    const ref = findRef((await driver.callTool("snapshot")).content[0]?.text ?? "", '"Hover me"');
    await driver.callTool("back");
    assert.match(await driver.callExpectingError("click_ref", { ref }), /stale/i);
  });

  await t.test("back over a same-URL pushState entry reports navigated (popstate fires, URL unchanged)", async () => {
    const spaUrl = `${harness.fixtureUrl}spa-same`;
    await driver.callTool("navigate", { url: spaUrl });
    await driver.callTool("click", { selector: "#push" });
    assert.equal(await title(), "pushed");
    const back = await driver.callJson<{ url: string; navigated: boolean }>("back");
    assert.equal(back.url, spaUrl);
    assert.equal(back.navigated, true, "the history index moved even though the URL string did not");
    assert.equal(await title(), "popped");
    const forward = await driver.callJson<{ url: string; navigated: boolean }>("forward");
    assert.equal(forward.navigated, true);
    assert.equal(forward.url, spaUrl);
  });

  await t.test("history reports when there was nowhere to go", async () => {
    const tab = await driver.callJson<{ tabId: string }>("new_tab", { url: formUrl });
    const back = await driver.callJson<{ url: string; navigated: boolean }>("back");
    // A fresh tab's only earlier entry is its initial blank page.
    assert.equal(back.navigated, true);
    const again = await driver.callJson<{ url: string; navigated: boolean }>("back");
    assert.equal(again.navigated, false);
    const closed = await driver.callJson<{ ok: boolean; activeTabId: string }>("close_tab", { tabId: tab.tabId });
    const active = (await driver.callJson<(TabInfo & { tabId: string })[]>("list_tabs")).find((x) => x.active);
    assert.equal(closed.activeTabId, active?.tabId, "close_tab reports which tab is now active");
  });

  await t.test("concurrent calls on one tab are queued, not interleaved", async () => {
    // Two clicks from the same snapshot: the first invalidates it, so the
    // second must be refused rather than click whatever is there by then.
    const ref = await refOf('"Hover me"');
    const clicks = await Promise.allSettled([
      driver.callTool("click_ref", { ref }),
      driver.callTool("click_ref", { ref }),
    ]);
    assert.deepEqual(clicks.map((c) => c.status).sort(), ["fulfilled", "rejected"]);
    const rejected = clicks.find((c) => c.status === "rejected") as PromiseRejectedResult;
    assert.match(String(rejected.reason), /stale/i);

    // Two navigations: each completes and reports its own destination —
    // neither is cancelled by, nor reports the outcome of, the other. Which
    // one runs last is up to arrival order.
    const results = await Promise.all([
      driver.callJson<{ ok: boolean; url: string }>("navigate", { url: formUrl }),
      driver.callJson<{ ok: boolean; url: string }>("navigate", { url: harness.fixtureUrl }),
    ]);
    assert.deepEqual(
      results.map((r) => r.url),
      [formUrl, harness.fixtureUrl]
    );
    const tabs = await driver.callJson<TabInfo[]>("list_tabs");
    assert.ok([formUrl, harness.fixtureUrl].includes(tabs.find((x) => x.active)?.url ?? ""));
  });

  await t.test("errors are plain text a model can act on; contradictory options are refused", async () => {
    await driver.callTool("navigate", { url: formUrl });
    const timeout = await driver.callExpectingError("click", { selector: "#does-not-exist", timeoutMs: 300 });
    assert.match(timeout, /Timeout 300ms exceeded/);
    assert.ok(!timeout.includes("Call log"), timeout);
    assert.ok(!timeout.includes("\u001b["), "no terminal color codes");

    const clip = { x: 0, y: 0, width: 10, height: 10 };
    assert.match(await driver.callExpectingError("screenshot", { fullPage: true, clip }), /cannot be combined/);
    assert.match(await driver.callExpectingError("screenshot", { quality: 80 }), /quality/);
    const ref = findRef((await driver.callTool("snapshot")).content[0]?.text ?? "", '"Hover me"');
    assert.match(await driver.callExpectingError("screenshot", { ref, fullPage: true }), /cannot be combined/);
  });

  await t.test("tools are annotated and the server explains itself", async () => {
    const annotations = await driver.listToolAnnotations();
    assert.equal(annotations.snapshot.readOnlyHint, true);
    assert.equal(annotations.get_html.readOnlyHint, true);
    assert.equal(annotations.navigate.readOnlyHint, false);
    assert.equal(annotations.click_ref.destructiveHint, true);
    assert.ok(Object.values(annotations).every((a) => typeof a.readOnlyHint === "boolean"));
    assert.match(driver.instructions() ?? "", /active tab/);
  });

  await t.test("analyze_traffic returns what it captured when a page never goes idle", async () => {
    const result = await driver.callJson<{
      timedOut: boolean;
      totalRequests: number;
      finalUrl: string;
      documentStatus: number | null;
    }>("analyze_traffic", { url: `${harness.fixtureUrl}never-idle` });
    assert.equal(result.timedOut, true);
    assert.equal(result.documentStatus, 200, "the document status is in the captured traffic even on timeout");
    assert.equal(result.finalUrl, `${harness.fixtureUrl}never-idle`);
    assert.ok(result.totalRequests >= 2, `expected the document and the hanging request, got ${result.totalRequests}`);

    const filtered = await driver.callJson<{ tabTotalRequests: number; totalRequests: number }>("get_traffic", {
      urlContains: "/hang",
    });
    assert.equal(filtered.totalRequests, 1);
    assert.ok(filtered.tabTotalRequests > filtered.totalRequests);
    // The tab is still usable afterwards.
    assert.equal((await driver.callJson<{ status: number }>("navigate", { url: formUrl })).status, 200);
  });

  await t.test("a failed navigation also invalidates refs", async () => {
    const ref = await refOf('"Hover me"');
    await driver.callExpectingError("navigate", { url: "http://127.0.0.1:9/" }); // nothing listens there
    assert.match(await driver.callExpectingError("click_ref", { ref }), /stale/i);
  });

  await t.test("extract_text, extract_markdown and screenshot can be scoped to one ref", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    let snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    const heading = (await driver.callTool("extract_text", { ref: findRef(snap, "heading") })).content[0]?.text;
    assert.equal(heading, FIXTURE_MARKER);
    const md = (await driver.callTool("extract_markdown", { ref: findRef(snap, "heading") })).content[0]?.text ?? "";
    assert.equal(md.trim().replaceAll("\\", ""), FIXTURE_MARKER); // markdown escapes the underscores

    const full = pngSize((await driver.callTool("screenshot")).content[0]?.data ?? "");
    snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    const shot = await driver.callTool("screenshot", { ref: findRef(snap, 'button "Submit"') });
    const button = pngSize(shot.content[0]?.data ?? "");
    assert.ok(button.width < full.width && button.height < full.height, JSON.stringify({ button, full }));
  });

  await t.test("a wedged mutation on one tab does not block a mutation on another tab", async () => {
    const tabB = await driver.callJson<{ tabId: string }>("new_tab", { url: harness.fixtureUrl });
    // fill_form captures the ACTIVE tab server-side, so this subtest
    // hinges on the capture landing on the wedged tab before the switch
    // to B. The in-flight POST count (the harness runs the server
    // in-process) is the first-line synchronization; the retry loop is
    // the guarantee: a fill that captured B fails ref validation there
    // within milliseconds, while one that captured the wedged A cannot
    // settle before its 8s field timeout — so "still pending after B's
    // navigation" is observable proof of capture, and a lost race is
    // detected and retried with a fresh wedged tab instead of flaking.
    const { transports } = await import("../server.js");
    let tabAId = "";
    let fillSettled = false;
    let fillError = "";
    let fill: Promise<void> = Promise.resolve();
    let captured = false;
    for (let attempt = 0; attempt < 3 && !captured; attempt++) {
      const tabA = await driver.callJson<{ tabId: string; url: string }>("new_tab", {
        url: `${harness.fixtureUrl}busy-form`,
      });
      tabAId = tabA.tabId;
      const snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
      const nameRef = findRef(snap, '"Name"');
      const wedgeRef = findRef(snap, '"Wedge"');
      // Arm the wedge by hovering (hover_ref keeps the snapshot valid, so
      // the fill_form below still passes ref validation and wedges inside
      // its in-page kind check for the full field timeout).
      await driver.callTool("hover_ref", { ref: wedgeRef, timeoutMs: 3000 }).catch(() => {});
      fillSettled = false;
      fillError = "";
      fill = driver
        .callTool("fill_form", { fields: [{ ref: nameRef, value: "Ada" }], timeoutMs: 8000 })
        .then(() => {
          fillSettled = true;
        })
        .catch((err: unknown) => {
          fillSettled = true;
          fillError = err instanceof Error ? err.message : String(err);
        });
      await eventually(
        async () => ([...transports.values()].some((r) => r.inFlight > 0) ? true : undefined),
        "the fill_form POST to be in flight server-side"
      );
      await driver.callTool("switch_tab", { tabId: tabB.tabId });
      const nav = await driver.callJson<{ status: number }>("navigate", { url: formUrl });
      assert.equal(nav.status, 200, "tab B's navigation completes while tab A's mutation is still pending");
      captured = !fillSettled;
      if (!captured) {
        await driver.callTool("switch_tab", { tabId: tabAId });
        await driver.callTool("close_tab", { tabId: tabAId });
      }
    }
    assert.ok(captured, `fill_form never captured the wedged tab (last error: ${fillError})`);
    assert.equal(fillSettled, false, `the wedged tab's fill_form must still be pending (error so far: ${fillError})`);
    await fill;
    await driver.callTool("close_tab", { tabId: tabB.tabId });
    // Close the wedged tab too (close is unqueued and prompt): leaving it
    // active would poison the next subtest's first navigation.
    await driver.callTool("switch_tab", { tabId: tabAId });
    await driver.callTool("close_tab", { tabId: tabAId });
  });

  await t.test("replay_request on a wedged page times out at the outer bound and resets the tab", async () => {
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}busy-form` });
    const traffic = await driver.callJson<{ requests: { id: number; url: string; resourceType: string }[] }>(
      "get_traffic",
      { urlContains: "busy-form" }
    );
    const doc = traffic.requests.find((r) => r.resourceType === "document");
    assert.ok(doc, JSON.stringify(traffic.requests));
    // Wedge the main thread on demand (the click may itself time out
    // against the loop it arms — either way the wedge is in).
    await driver.callTool("click", { selector: "#wedge", timeoutMs: 3000 }).catch(() => {});
    // The in-page fetch can neither run nor abort (its timer needs the
    // blocked main thread): the outer race must fire and the tab must be
    // recreated, killing the abandoned fetch, rather than leaving the
    // queue released behind a still-running replay.
    assert.match(
      await driver.callExpectingError("replay_request", { id: doc.id, timeoutMs: 1000 }),
      /timed out after 1000ms.*tab was reset/
    );
    assert.equal((await driver.callJson<{ status: number }>("navigate", { url: formUrl })).status, 200);
  });

  // Last: this wedges the tab's main thread for good (mutate queue must
  // still release — the fill_form call itself fails bounded instead of
  // hanging the queue behind it forever).
  await t.test("fill_form fails bounded on a wedged main thread instead of hanging the queue", async () => {
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}busy-form` });
    const snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    const nameRef = findRef(snap, '"Name"');
    // Arm the wedge deliberately AFTER the snapshot (no parse-time race)
    // by hovering — hover_ref is the one ref tool that keeps the snapshot
    // valid, so fill_form below still reaches its in-page kind check and
    // fails bounded there instead of at ref validation.
    await driver.callTool("hover_ref", { ref: findRef(snap, '"Wedge"'), timeoutMs: 3000 }).catch(() => {});
    const err = await driver.callExpectingError("fill_form", {
      fields: [{ ref: nameRef, value: "Ada" }],
      timeoutMs: 1000,
    });
    assert.match(err, /fill_form: field 0/, err);
    // The queue released: a second mutation on the same wedged tab runs
    // and settles bounded too (a wedged queue would hang it instead).
    // (Navigating away from a busy-looped renderer is not required to
    // work — the tab is closed outright below.)
    const err2 = await driver.callExpectingError("fill_form", {
      fields: [{ ref: nameRef, value: "Ada" }],
      timeoutMs: 1000,
    });
    assert.match(err2, /stale/i, err2); // first fill invalidated the snapshot; the call ran and settled
    const tabs = await driver.callJson<(TabInfo & { tabId: string })[]>("list_tabs");
    const wedged = tabs.find((tab) => tab.active);
    assert.ok(wedged, "wedged tab still listed");
    const fresh = await driver.callJson<{ tabId: string; url: string }>("new_tab", { url: formUrl });
    assert.equal(fresh.url, formUrl, "a fresh tab navigates fine after the wedged tab");
    await driver.callTool("close_tab", { tabId: wedged.tabId });
  });

  // A snapshot on a wedged page must fail bounded (NAV_TIMEOUT_MS here),
  // never hang the tab's snapshot queue behind an unbounded ariaSnapshot.
  await t.test("snapshot fails bounded on a wedged main thread", async () => {
    await driver.callTool("navigate", { url: `${harness.fixtureUrl}busy-form` });
    const wedgedId = (await driver.callJson<(TabInfo & { tabId: string })[]>("list_tabs")).find((tab) => tab.active)
      ?.tabId as string;
    const snap = (await driver.callTool("snapshot")).content[0]?.text ?? "";
    await driver.callTool("hover_ref", { ref: findRef(snap, '"Wedge"'), timeoutMs: 3000 }).catch(() => {});
    // A fresh tab first (the wedged one cannot be closed while it is the
    // last remaining tab), then back to the wedged tab for the snapshot.
    const fresh = await driver.callJson<{ tabId: string; url: string }>("new_tab", { url: formUrl });
    assert.equal(fresh.url, formUrl);
    await driver.callTool("switch_tab", { tabId: wedgedId });
    const startedAt = Date.now();
    const err = await driver.callExpectingError("snapshot");
    assert.ok(Date.now() - startedAt < 15000, "the snapshot settled bounded instead of hanging");
    assert.match(err, /snapshot timed out after 6000ms/, err);
    await driver.callTool("close_tab", { tabId: wedgedId });
    const tabs = await driver.callJson<(TabInfo & { tabId: string })[]>("list_tabs");
    assert.ok(
      tabs.some((tab) => tab.tabId === fresh.tabId),
      "the fresh tab is still open and serving"
    );
  });
});
