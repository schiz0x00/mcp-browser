// MCP resources (browser://tabs and the per-tab templates) and the
// session activity log (get_session_log), against the default harness
// (cookie gate OFF, so the traffic resource must not carry cookie
// values — the same scrubbing as get_traffic).
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_COOKIE_SECRET, FIXTURE_CONSOLE_MARKER } from "./harness";
import { connect, eventually, type Driver } from "./mcp-client";

interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

interface SessionLogEntryShape {
  id: number;
  ts: number;
  tool: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  args: Record<string, unknown>;
}

function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line as string);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return (m as RegExpExecArray)[1];
}

test("mcp-browser e2e: MCP resources and the session log", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;
  const activeTab = async () => (await driver.callJson<TabInfo[]>("list_tabs")).find((tab) => tab.active) as TabInfo;

  await t.test("resources and templates are listed; no snapshot resource exists", async () => {
    const resources = await driver.listResources();
    assert.ok(
      resources.some((r) => r.uri === "browser://tabs"),
      JSON.stringify(resources)
    );
    const templates = await driver.listResourceTemplates();
    const uris = templates.map((tpl) => tpl.uriTemplate);
    for (const expected of [
      "browser://tab/{tabId}/console",
      "browser://tab/{tabId}/traffic",
      "browser://tab/{tabId}/dialogs",
    ]) {
      assert.ok(uris.includes(expected), `missing template ${expected}: ${uris.join(",")}`);
    }
    assert.ok(!uris.some((u) => u.includes("snapshot")), "a snapshot resource would mint refs on read");
  });

  await t.test("browser://tabs and the per-tab resources read current session state", async () => {
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    const tab = await activeTab();

    const tabs = JSON.parse(await driver.readResource("browser://tabs")) as TabInfo[];
    assert.ok(tabs.some((x) => x.tabId === tab.tabId && x.active));

    // Template listing enumerates this tab's resources.
    const resources = await driver.listResources();
    assert.ok(
      resources.some((r) => r.uri === `browser://tab/${tab.tabId}/console`),
      `template list should enumerate the tab: ${resources.map((r) => r.uri).join(",")}`
    );

    const consoleText = await driver.readResource(`browser://tab/${tab.tabId}/console`);
    assert.ok(consoleText.includes(FIXTURE_CONSOLE_MARKER), consoleText);

    await driver.callTool("navigate", { url: url("dialogs"), waitUntil: "load" });
    await driver.callTool("click", { selector: "#alert-btn" });
    const dialogs = JSON.parse(await driver.readResource(`browser://tab/${tab.tabId}/dialogs`)) as {
      type: string;
      message: string;
    }[];
    assert.ok(
      dialogs.some((d) => d.type === "alert" && d.message === "Heads up"),
      JSON.stringify(dialogs)
    );

    assert.match(await driver.readResourceExpectingError("browser://tab/deadbeef/console"), /Unknown tabId/);
  });

  await t.test("resource reads are counted in mcp_resource_reads_total (ok and error, per template)", async () => {
    // Snapshot /metrics around EACH read and assert that template's label
    // moved by exactly one — a misnamed or uncounted template (name and
    // URI suffix are separate fields) cannot pass on cumulative counts
    // left over from earlier subtests.
    const metricsText = async () => (await fetch(`${harness.appUrl}/metrics`)).text();
    const count = (text: string, resource: string, status: string): number => {
      const m = new RegExp(
        `^mcp_resource_reads_total\\{resource="${resource}",status="${status}"\\} (\\d+)$`,
        "m"
      ).exec(text);
      return m === null ? 0 : Number(m[1]);
    };
    const tab = await activeTab();
    const okReads: [string, string][] = [
      ["tabs", "browser://tabs"],
      ["tab_console", `browser://tab/${tab.tabId}/console`],
      ["tab_traffic", `browser://tab/${tab.tabId}/traffic`],
      ["tab_dialogs", `browser://tab/${tab.tabId}/dialogs`],
    ];
    for (const [label, uri] of okReads) {
      const before = await metricsText();
      await driver.readResource(uri);
      const after = await metricsText();
      assert.equal(count(after, label, "ok") - count(before, label, "ok"), 1, `${label} ok delta`);
      assert.equal(count(after, label, "error") - count(before, label, "error"), 0, `${label} error unchanged`);
    }
    for (const [label, suffix] of [
      ["tab_console", "console"],
      ["tab_traffic", "traffic"],
      ["tab_dialogs", "dialogs"],
    ] as const) {
      const before = await metricsText();
      await driver.readResourceExpectingError(`browser://tab/deadbeef/${suffix}`);
      const after = await metricsText();
      assert.equal(count(after, label, "error") - count(before, label, "error"), 1, `${label} error delta`);
      assert.equal(count(after, label, "ok") - count(before, label, "ok"), 0, `${label} ok unchanged`);
    }
  });

  await t.test(
    "the traffic resource carries the summary + recent requests, cookie values scrubbed (gate off)",
    async () => {
      await driver.callTool("navigate", { url: url("set-cookie"), waitUntil: "load" });
      await driver.callTool("navigate", { url: url("set-cookie"), waitUntil: "load" });
      const tab = await activeTab();
      const text = await eventually(async () => {
        const body = await driver.readResource(`browser://tab/${tab.tabId}/traffic`);
        return (body.match(/"set-cookie"/g) ?? []).length >= 2 ? body : undefined;
      }, "both set-cookie responses to be in the traffic resource");

      const parsed = JSON.parse(text) as {
        summary: { totalRequests: number };
        totalRequests: number;
        shownRequests: number;
        requests: { url: string }[];
      };
      assert.equal(parsed.summary.totalRequests, parsed.totalRequests);
      assert.ok(parsed.shownRequests <= 50);
      assert.ok(parsed.requests.length >= 2);
      assert.ok(text.includes("REDACTED"), "cookie values are replaced by the marker");
      assert.ok(!text.includes(FIXTURE_COOKIE_SECRET), "the cookie secret must not reach the resource");
    }
  );

  await t.test("get_session_log records calls (run_steps steps individually) without secret values", async () => {
    const typedSecret = "typed-secret-value-12345";
    const tokenSecret = "sessionlog-token-secret";
    await driver.callTool("navigate", { url: `${url("")}?access_token=${tokenSecret}`, waitUntil: "load" });
    const ref = findRef((await driver.callTool("snapshot")).content[0]?.text ?? "", 'textbox "Username"');
    await driver.callTool("type", { ref, text: typedSecret });
    await driver.callJson("run_steps", {
      steps: [{ tool: "extract_text", arguments: {} }],
    });
    await driver.callExpectingError("click", { selector: "#does-not-exist", timeoutMs: 200 });

    const log = await driver.callJson<{ entries: SessionLogEntryShape[] }>("get_session_log");
    const serialized = JSON.stringify(log);
    assert.ok(!serialized.includes(typedSecret), "typed text is never recorded");
    assert.ok(!serialized.includes(tokenSecret), "URL credentials are redacted");
    const tools = log.entries.map((e) => e.tool);
    for (const expected of ["navigate", "type", "run_steps", "extract_text"]) {
      assert.ok(tools.includes(expected), `expected a ${expected} entry in: ${tools.join(",")}`);
    }
    const typeEntry = [...log.entries].reverse().find((e) => e.tool === "type");
    assert.equal(typeEntry?.args.textLength, typedSecret.length);
    assert.ok(!("text" in (typeEntry?.args ?? {})));
    assert.ok(log.entries.every((e) => typeof e.id === "number" && typeof e.ts === "number"));
    assert.deepEqual(
      log.entries.map((e) => e.id),
      [...log.entries.map((e) => e.id)].sort((a, b) => a - b),
      "entries are newest last"
    );

    const failed = await driver.callJson<{ entries: SessionLogEntryShape[] }>("get_session_log", {
      failedOnly: true,
    });
    assert.ok(failed.entries.length >= 1);
    assert.ok(failed.entries.every((e) => !e.ok));
    assert.ok(failed.entries.some((e) => e.tool === "click"));

    const lastId = log.entries.at(-1)?.id ?? 0;
    const after = await driver.callJson<{ entries: SessionLogEntryShape[] }>("get_session_log", {
      since: lastId,
      limit: 2,
    });
    assert.ok(after.entries.length <= 2);
    assert.ok(
      after.entries.every((e) => e.id > lastId),
      JSON.stringify(after.entries)
    );

    // The tool-layer limit plumbing itself: with no `since`, limit 1 must
    // return exactly the most recent prior entry (the get_session_log
    // call above, recorded after it returned) — if the tool dropped
    // `limit`, this would return the whole log instead.
    const limited = await driver.callJson<{ entries: SessionLogEntryShape[] }>("get_session_log", { limit: 1 });
    assert.equal(limited.entries.length, 1, JSON.stringify(limited.entries));
    assert.equal(limited.entries[0].tool, "get_session_log");
    assert.ok((limited.entries[0].id ?? 0) > lastId);
  });

  await t.test("get_session_log records run_steps steps that fail before dispatch", async () => {
    await driver.callJson("run_steps", {
      stopOnError: false,
      steps: [
        { tool: "click", arguments: { selector: 123 } },
        { tool: "no_such_tool", arguments: {} },
      ],
    });
    const failed = await driver.callJson<{ entries: SessionLogEntryShape[] }>("get_session_log", {
      failedOnly: true,
      limit: 50,
    });
    assert.ok(
      failed.entries.some((e) => e.tool === "click" && !e.ok),
      `invalid click step recorded: ${JSON.stringify(failed.entries.map((e) => e.tool))}`
    );
    assert.ok(
      failed.entries.some((e) => e.tool === "no_such_tool" && !e.ok),
      "unknown step recorded"
    );
  });

  await t.test("get_session_log redacts credentials out of recorded ERROR strings", async () => {
    const errorSecret = "errorpath-token-secret-6789";
    // A failing navigate whose error echoes the token-bearing URL
    // (dead port): the stored error must carry the redaction, not the
    // secret. Removing redactUrlsInText from SessionLogStore.record
    // fails this (and the unit test in session-log.test.ts).
    await driver.callExpectingError("navigate", {
      url: `http://127.0.0.1:9/?access_token=${errorSecret}`,
      waitUntil: "load",
    });
    const failed = await driver.callJson<{ entries: SessionLogEntryShape[] }>("get_session_log", {
      tool: "navigate",
      failedOnly: true,
      limit: 50,
    });
    const entry = [...failed.entries].reverse().find((e) => (e.error ?? "").includes("127.0.0.1:9"));
    assert.ok(entry, `a failed navigate entry with the dead-port URL: ${JSON.stringify(failed.entries)}`);
    assert.ok(!(entry.error ?? "").includes(errorSecret), `error leaked its token: ${entry.error}`);
    assert.match(entry.error ?? "", /%5BREDACTED%5D|\[REDACTED\]/);
  });
});
