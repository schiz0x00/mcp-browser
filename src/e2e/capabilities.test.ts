// End-to-end coverage of the round-1 capability tools, each driven
// through the MCP client against its fixture page: get_response_body
// (traffic ids, text and binary bodies, redirect/unknown errors),
// scroll (ref/top/bottom/delta, refs surviving), dialogs (default
// dismiss, accept + promptText, `once` reverting, the log), emulate
// (viewport/color-scheme/timezone read back from a reloaded fixture,
// invalid timezone, reset), and query_elements (count/text/href/
// attributes, limit, no-match, schema rejection).
//
// Order matters within the one session: emulation and dialog-policy
// changes are session/tab state, so those subtests run last and each
// restores the defaults before it finishes.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_API_BODY, FIXTURE_BINARY_BYTES } from "./harness";
import { connect, eventually, type Driver } from "./mcp-client";

interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

interface TrafficResult {
  requests: { id: number; url: string; status?: number }[];
}

interface DialogEntry {
  id: number;
  type: string;
  message: string;
  defaultValue?: string;
  action: string;
  promptText?: string;
  ts: number;
}

function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return m[1];
}

test("mcp-browser e2e: capability tools", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;
  const title = async () => (await driver.callJson<TabInfo[]>("list_tabs")).find((tab) => tab.active)?.title ?? "";
  const snapshot = async () => (await driver.callTool("snapshot")).content[0]?.text ?? "";
  const extractText = async () => (await driver.callTool("extract_text")).content[0]?.text ?? "";
  const trafficEntry = async (needle: string) =>
    (await driver.callJson<TrafficResult>("get_traffic")).requests.find(
      (r) => r.url.includes(needle) && r.status !== undefined
    );

  await t.test("query_elements extracts tag, text, visibility, attributes and resolved URLs", async () => {
    await driver.callTool("navigate", { url: url("list"), waitUntil: "load" });
    const result = await driver.callJson<{
      total: number;
      shown: number;
      truncated: boolean;
      elements: {
        index: number;
        tag: string;
        text: string;
        visible: boolean;
        attributes: Record<string, string>;
        href?: string;
        src?: string;
      }[];
    }>("query_elements", { selector: "li a", attributes: ["data-kind"] });
    assert.equal(result.total, 4);
    assert.equal(result.shown, 4);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.elements[0], {
      index: 0,
      tag: "a",
      text: "Alpha",
      visible: true,
      attributes: { "data-kind": "alpha" },
      href: url("target"),
    });
    assert.equal(result.elements[1].text, "Beta link", "innerText whitespace is normalized");
    assert.equal(result.elements[1].href, "https://example.com/beta");
    assert.equal(result.elements[2].attributes["data-kind"], "gamma");
    assert.equal(result.elements[3].visible, false, "the display:none link is reported invisible");
    assert.equal(result.elements[3].href, url("hidden"));

    const img = await driver.callJson<{ elements: { src?: string }[] }>("query_elements", { selector: "img" });
    assert.equal(img.elements[0].src, url("pic.png"), "src is the resolved absolute URL");

    const limited = await driver.callJson<{
      total: number;
      shown: number;
      truncated: boolean;
      elements: { index: number }[];
    }>("query_elements", { selector: "li a", limit: 2 });
    assert.equal(limited.total, 4, "total counts every match, not just the shown slice");
    assert.equal(limited.shown, 2);
    assert.equal(limited.truncated, true);
    assert.deepEqual(
      limited.elements.map((e) => e.index),
      [0, 1]
    );

    const none = await driver.callJson<{ total: number; shown: number; truncated: boolean; elements: unknown[] }>(
      "query_elements",
      { selector: ".no-such-thing" }
    );
    assert.deepEqual(none, { total: 0, shown: 0, truncated: false, elements: [] });

    const badAttribute = await driver.callExpectingError("query_elements", {
      selector: "a",
      attributes: ["not an attribute!"],
    });
    assert.match(badAttribute, /attribute/i);

    // Past the in-page innerText budget, later elements use the bounded
    // rendered-text walk: hidden descendants must still not appear.
    await driver.callTool("navigate", { url: url("query-hidden"), waitUntil: "load" });
    const pastBudget = await driver.callJson<{ elements: { text: string }[] }>("query_elements", {
      selector: ".fill, .target",
      limit: 20,
    });
    const target = pastBudget.elements.at(-1);
    assert.equal(target?.text, "Outer", "the fallback walk skips display:none descendants");
  });

  await t.test("extract_metadata keeps og:/twitter: __proto__ keys as data", async () => {
    await driver.callTool("navigate", { url: url("metadata-proto"), waitUntil: "load" });
    const meta = await driver.callJson<{ openGraph: Record<string, string>; twitter: Record<string, string> }>(
      "extract_metadata"
    );
    assert.equal(Object.hasOwn(meta.openGraph, "__proto__"), true);
    assert.equal(meta.openGraph["__proto__"], "proto-value");
    assert.equal(Object.hasOwn(meta.twitter, "__proto__"), true);
    assert.equal(meta.twitter["__proto__"], "twitter-proto-value");
  });

  await t.test("get_response_body reads captured JSON and binary bodies by traffic id", async () => {
    await driver.callTool("navigate", { url: url("api-data"), waitUntil: "load" });
    const jsonEntry = await eventually(async () => trafficEntry("/api/item"), "the /api/item traffic entry");
    const body = await driver.callJson<{
      id: number;
      url: string;
      status: number;
      mimeType: string;
      sizeBytes: number;
      encoding: string;
      body: string;
    }>("get_response_body", { id: jsonEntry.id });
    assert.equal(body.id, jsonEntry.id);
    assert.equal(body.status, 200);
    assert.match(body.mimeType, /application\/json/);
    assert.equal(body.encoding, "utf8");
    assert.deepEqual(JSON.parse(body.body), FIXTURE_API_BODY);
    assert.equal(body.sizeBytes, Buffer.byteLength(JSON.stringify(FIXTURE_API_BODY)));

    const binaryEntry = await eventually(async () => trafficEntry("/binary"), "the /binary traffic entry");
    const binary = await driver.callJson<{ encoding: string; body: string; mimeType: string }>("get_response_body", {
      id: binaryEntry.id,
    });
    assert.equal(binary.encoding, "base64");
    assert.match(binary.mimeType, /application\/octet-stream/);
    assert.equal(binary.body, Buffer.from(FIXTURE_BINARY_BYTES).toString("base64"));

    assert.match(await driver.callExpectingError("get_response_body", { id: 999999 }), /Unknown traffic id/);

    // A redirect response has no body to read.
    await driver.callTool("navigate", { url: `${url("redirect")}?to=${encodeURIComponent(url("api/item"))}` });
    const redirectEntry = await eventually(async () => {
      const entry = (await driver.callJson<TrafficResult>("get_traffic")).requests.find(
        (r) => r.url.includes("/redirect") && r.status === 302
      );
      return entry;
    }, "the redirect traffic entry");
    assert.match(await driver.callExpectingError("get_response_body", { id: redirectEntry.id }), /redirect/);
  });

  await t.test("scroll moves by ref, to top/bottom and by delta — without invalidating refs", async () => {
    await driver.callTool("navigate", { url: url("tall"), waitUntil: "load" });
    const ref = findRef(await snapshot(), "Scroll target marker");

    const bottom = await driver.callJson<{
      ok: boolean;
      scrollY: number;
      scrollHeight: number;
      viewportHeight: number;
      atBottom: boolean;
    }>("scroll", { to: "bottom" });
    assert.equal(bottom.ok, true);
    assert.ok(bottom.scrollHeight > bottom.viewportHeight, "the fixture page is taller than the viewport");
    assert.equal(bottom.atBottom, true);

    // The ref from the snapshot taken before scrolling still resolves:
    // scroll by ref to the marker part-way down.
    const toRef = await driver.callJson<{ scrollY: number; atBottom: boolean }>("scroll", { ref });
    assert.ok(toRef.scrollY > 1000, `expected to have scrolled to the marker, at ${toRef.scrollY}`);
    assert.equal(toRef.atBottom, false);

    const top = await driver.callJson<{ scrollY: number; atBottom: boolean }>("scroll", { to: "top" });
    assert.equal(top.scrollY, 0);
    assert.equal(top.atBottom, false);

    const delta = await driver.callJson<{ scrollY: number }>("scroll", { deltaY: 500 });
    assert.ok(Math.abs(delta.scrollY - 500) <= 2, `expected ~500, at ${delta.scrollY}`);
    const back = await driver.callJson<{ scrollY: number }>("scroll", { deltaY: -200, deltaX: 10 });
    assert.ok(Math.abs(back.scrollY - 300) <= 2, `expected ~300, at ${back.scrollY}`);

    assert.match(await driver.callExpectingError("scroll", {}), /exactly one/);
    assert.match(await driver.callExpectingError("scroll", { to: "bottom", deltaY: 10 }), /exactly one/);
    assert.match(await driver.callExpectingError("scroll", { ref, to: "top" }), /exactly one/);
    assert.match(await driver.callExpectingError("scroll", { deltaY: 100001 }), /100000/);
    // An unknown ref is rejected (scroll stamps the snapshot generation
    // like the other ref tools, so a republished token cannot resurrect).
    assert.match(await driver.callExpectingError("scroll", { ref: "e999" }), /Unknown ref/);
  });

  await t.test("scroll is instant on a smooth-scroll page: metrics reflect the landing position", async () => {
    await driver.callTool("navigate", { url: url("tall-smooth"), waitUntil: "load" });
    const bottom = await driver.callJson<{ scrollY: number; atBottom: boolean }>("scroll", { to: "bottom" });
    assert.equal(
      bottom.atBottom,
      true,
      `smooth scroll must land before metrics are read, at scrollY=${bottom.scrollY}`
    );
    const delta = await driver.callJson<{ scrollY: number }>("scroll", { deltaY: -500 });
    assert.ok(delta.scrollY >= 0 && delta.scrollY < bottom.scrollY, "delta scroll lands instantly too");
    const top = await driver.callJson<{ scrollY: number }>("scroll", { to: "top" });
    assert.equal(top.scrollY, 0);
  });

  await t.test(
    "emulate sets viewport, scheme, motion, media, UA, locale, timezone and geolocation; reset clears",
    async () => {
      interface Emulation {
        viewport?: { width: number; height: number };
        colorScheme?: string;
        reducedMotion?: string;
        media?: string;
        userAgent?: string;
        locale?: string;
        timezoneId?: string;
        geolocation?: { latitude: number; longitude: number; accuracy?: number };
      }
      await driver.callTool("navigate", { url: url("emulation"), waitUntil: "load" });
      // Reset on failure too, not only on the happy path at the end.
      t.after(async () => {
        await driver.callJson("emulate", { reset: true }).catch(() => {});
      });
      assert.match(await extractText(), /width:1280/, "the default viewport before any emulation");

      const set = await driver.callJson<Emulation>("emulate", {
        viewport: { width: 400, height: 300 },
        colorScheme: "dark",
        reducedMotion: "reduce",
        media: "print",
        userAgent: "mcp-browser-e2e-agent",
        locale: "fr-FR",
        timezoneId: "America/New_York",
      });
      assert.deepEqual(set, {
        viewport: { width: 400, height: 300 },
        colorScheme: "dark",
        reducedMotion: "reduce",
        media: "print",
        userAgent: "mcp-browser-e2e-agent",
        locale: "fr-FR",
        timezoneId: "America/New_York",
      });

      await driver.callTool("click", { selector: "#render-btn" });
      const rendered = await extractText();
      assert.match(rendered, /width:400/);
      assert.match(rendered, /scheme:dark/);
      assert.match(rendered, /motion:reduce/);
      assert.match(rendered, /media:print/);
      assert.match(rendered, /ua:mcp-browser-e2e-agent/);
      assert.match(rendered, /locale:fr/);
      assert.match(rendered, /tz:America\/New_York/);

      // Everything still in force after a reload (the timezone assertion
      // in particular is the reloaded page's own Intl result).
      await driver.callTool("reload");
      await driver.callTool("click", { selector: "#render-btn" });
      const afterReload = await extractText();
      assert.match(afterReload, /width:400/);
      assert.match(afterReload, /scheme:dark/);
      assert.match(afterReload, /media:print/);
      assert.match(afterReload, /tz:America\/New_York/);

      // A partial call keeps the other overrides in force.
      const partially = await driver.callJson<Emulation>("emulate", {
        viewport: { width: 500, height: 300 },
        geolocation: { latitude: 48.85, longitude: 2.35, accuracy: 20 },
      });
      assert.deepEqual(partially.viewport, { width: 500, height: 300 });
      assert.equal(partially.timezoneId, "America/New_York");
      assert.deepEqual(partially.geolocation, { latitude: 48.85, longitude: 2.35, accuracy: 20 });

      // An unknown zone is rejected by the backend and changes nothing.
      assert.match(await driver.callExpectingError("emulate", { timezoneId: "Not/AZone" }), /Invalid timezoneId/);
      const afterError = await driver.callJson<Emulation>("emulate", { viewport: { width: 500, height: 300 } });
      assert.equal(afterError.timezoneId, "America/New_York", "the failed call left the state untouched");

      assert.match(await driver.callExpectingError("emulate", {}), /at least one/);
      assert.match(await driver.callExpectingError("emulate", { locale: "en US!!" }), /locale|BCP-47/i);

      assert.deepEqual(await driver.callJson("emulate", { reset: true }), {});
      // Fields given alongside reset apply on top of the cleared state.
      assert.deepEqual(await driver.callJson("emulate", { reset: true, colorScheme: "dark" }), {
        colorScheme: "dark",
      });
      assert.deepEqual(await driver.callJson("emulate", { reset: true }), {});
      await driver.callTool("reload");
      const cleared = await extractText();
      assert.match(cleared, /width:1280/, "reset restores the default viewport");
      assert.match(cleared, /scheme:light/);
      assert.match(cleared, /motion:no-preference/);
      assert.match(cleared, /media:screen/);
      assert.ok(!cleared.includes("mcp-browser-e2e-agent"), cleared);
      assert.ok(!cleared.includes("America/New_York"), cleared);
    }
  );

  await t.test("dialogs are dismissed by default, then accepted with promptText, `once` reverting", async () => {
    t.after(async () => {
      await driver.callJson("set_dialog_handler", { action: "dismiss" }).catch(() => {});
    });
    await driver.callTool("navigate", { url: url("dialogs"), waitUntil: "load" });
    assert.deepEqual(await driver.callJson("get_dialogs"), [], "no dialog has fired yet in this session");

    const untilTitle = (expected: string) =>
      eventually(async () => ((await title()) === expected ? expected : undefined), `the title to become ${expected}`);

    // Default policy: dismiss.
    await driver.callTool("click", { selector: "#confirm-btn" });
    assert.equal(await untilTitle("confirm:false"), "confirm:false");
    await driver.callTool("click", { selector: "#prompt-btn" });
    assert.equal(await untilTitle("prompt:null"), "prompt:null");

    // Standing accept: confirm passes, a prompt answers with its default.
    assert.deepEqual(await driver.callJson("set_dialog_handler", { action: "accept" }), {
      action: "accept",
      once: false,
    });
    await driver.callTool("click", { selector: "#confirm-btn" });
    assert.equal(await untilTitle("confirm:true"), "confirm:true");

    // One shot: the supplied text answers the next prompt only.
    assert.deepEqual(
      await driver.callJson("set_dialog_handler", { action: "accept", promptText: "ada-lovelace", once: true }),
      { action: "accept", promptText: "ada-lovelace", once: true }
    );
    await driver.callTool("click", { selector: "#prompt-btn" });
    assert.equal(await untilTitle("prompt:ada-lovelace"), "prompt:ada-lovelace");

    // The one shot is spent: back to the standing accept, whose prompt
    // text is the dialog's own default.
    await driver.callTool("click", { selector: "#prompt-btn" });
    assert.equal(await untilTitle("prompt:default-name"), "prompt:default-name");

    await driver.callTool("click", { selector: "#alert-btn" });
    assert.equal(await untilTitle("alerted"), "alerted");

    const dialogs = await driver.callJson<DialogEntry[]>("get_dialogs");
    assert.deepEqual(
      dialogs.map((d) => [d.type, d.message, d.action]),
      [
        ["confirm", "Proceed?", "dismiss"],
        ["prompt", "Your name?", "dismiss"],
        ["confirm", "Proceed?", "accept"],
        ["prompt", "Your name?", "accept"],
        ["prompt", "Your name?", "accept"],
        ["alert", "Heads up", "accept"],
      ]
    );
    assert.equal(dialogs[1].defaultValue, "default-name");
    assert.ok(!("promptText" in dialogs[1]), "a dismissed prompt used no prompt text");
    assert.equal(dialogs[3].promptText, "ada-lovelace");
    assert.equal(dialogs[4].promptText, "default-name", "the reverted accept entered the prompt's own default text");
    assert.ok(dialogs.every((d) => typeof d.id === "number" && typeof d.ts === "number"));

    const since = await driver.callJson<DialogEntry[]>("get_dialogs", { since: dialogs[3].id });
    assert.deepEqual(
      since.map((d) => d.id),
      [dialogs[4].id, dialogs[5].id]
    );

    assert.match(await driver.callExpectingError("get_dialogs", { tabId: "deadbeef" }), /Unknown tabId/);
    assert.match(
      await driver.callExpectingError("set_dialog_handler", { action: "accept", promptText: "x".repeat(2001) }),
      /2000|too_big/i
    );

    // Restore the default for whatever runs after this file's session.
    assert.deepEqual(await driver.callJson("set_dialog_handler", { action: "dismiss" }), {
      action: "dismiss",
      once: false,
    });
  });

  await t.test("beforeunload is always accepted and does not consume a one-shot policy", async () => {
    const baseline = (await driver.callJson<DialogEntry[]>("get_dialogs")).at(-1)?.id ?? 0;
    await driver.callTool("navigate", { url: url("beforeunload"), waitUntil: "load" });
    // Standing dismiss would block leaving; the one-shot ACCEPT must be
    // reserved for the next USER dialog, not spent on beforeunload.
    assert.deepEqual(await driver.callJson("set_dialog_handler", { action: "accept", once: true }), {
      action: "accept",
      once: true,
    });
    // Leave via an anchor click (a user-gesture navigation, which is what
    // fires the beforeunload dialog in Chrome).
    await driver.callTool("click", { selector: "#leave" });
    assert.equal(
      (await driver.callJson<{ url: string; active: boolean }[]>("list_tabs")).find((tab) => tab.active)?.url,
      url("dialogs")
    );
    const dialogs = await driver.callJson<DialogEntry[]>("get_dialogs", { since: baseline });
    assert.ok(
      dialogs.some((d) => d.type === "beforeunload" && d.action === "accept"),
      `a beforeunload accept is logged: ${JSON.stringify(dialogs)}`
    );
    // The one-shot survived: the next confirm is accepted by it.
    await driver.callTool("click", { selector: "#confirm-btn" });
    await eventually(
      async () => ((await title()) === "confirm:true" ? true : undefined),
      "the one-shot accept to answer confirm"
    );
    // Spend-down: the standing dismiss is back for dialogs after that.
    await driver.callTool("click", { selector: "#confirm-btn" });
    await eventually(
      async () => ((await title()) === "confirm:false" ? true : undefined),
      "the standing dismiss to answer again"
    );
    assert.deepEqual(await driver.callJson("set_dialog_handler", { action: "dismiss" }), {
      action: "dismiss",
      once: false,
    });
  });

  await t.test("a long prompt default enters in full but is truncated in the dialog log", async () => {
    await driver.callTool("navigate", { url: url("long-prompt"), waitUntil: "load" });
    await driver.callJson("set_dialog_handler", { action: "accept" });
    await driver.callTool("click", { selector: "#long-btn" });
    await eventually(
      async () => ((await extractText()).includes("len:9000") ? true : undefined),
      "the full 9000-char default to be entered"
    );
    const dialogs = await driver.callJson<DialogEntry[]>("get_dialogs");
    const long = dialogs.at(-1);
    assert.equal(long?.type, "prompt");
    assert.ok((long?.promptText?.length ?? 0) <= 8192, `logged promptText is capped: ${long?.promptText?.length}`);
    assert.match(long?.promptText ?? "", /TRUNCATED/, "the log copy carries the truncation marker");
    assert.deepEqual(await driver.callJson("set_dialog_handler", { action: "dismiss" }), {
      action: "dismiss",
      once: false,
    });
  });
});
