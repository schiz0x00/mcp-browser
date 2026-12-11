// End-to-end coverage of the round-2 workflow tools, each driven through
// the MCP client against its fixture page: fill_form (one snapshot, many
// field kinds, upfront ref validation, type mismatch), run_steps (a
// multi-tool batch, stopOnError both ways, image placeholder, nested and
// bad-argument steps), wait_for_response (after a click, sinceId, timeout),
// the extended get_traffic filters, extract_metadata and extract_table.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_API_BODY } from "./harness";
import { connect, eventually, type Driver } from "./mcp-client";

interface RunStepsResult {
  completed: number;
  failed: number;
  results: {
    index: number;
    tool: string;
    ok: boolean;
    result?: unknown;
    error?: string;
    durationMs: number;
  }[];
}

interface TrafficEntryShape {
  id: number;
  method: string;
  url: string;
  status?: number;
  mimeType?: string;
  decodedSizeBytes?: number;
  failure?: string;
}

interface TrafficResult {
  tabTotalRequests: number;
  totalRequests: number;
  summary: { totalRequests: number };
  requests: TrafficEntryShape[];
}

function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return m[1];
}

test("mcp-browser e2e: workflow tools", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;
  const snapshot = async () => (await driver.callTool("snapshot")).content[0]?.text ?? "";
  const extractText = async () => (await driver.callTool("extract_text")).content[0]?.text ?? "";

  await t.test("fill_form sets every field kind from one snapshot and submits", async () => {
    await driver.callTool("navigate", { url: url("form-fill"), waitUntil: "load" });
    const snap = await snapshot();
    const result = await driver.callJson<{ ok: boolean; filled: number; submitted: boolean; url: string }>(
      "fill_form",
      {
        fields: [
          { ref: findRef(snap, 'textbox "Name"'), value: "Ada" },
          { ref: findRef(snap, 'textbox "Bio"'), value: "pioneer" },
          { ref: findRef(snap, 'checkbox "Agree"'), value: true },
          { ref: findRef(snap, 'radio "Plan pro"'), value: true },
          { ref: findRef(snap, '"Color"'), value: "b" },
          { ref: findRef(snap, '"Tags"'), value: ["a", "c"] },
          { ref: findRef(snap, '"Notes"'), value: "first programmer" },
        ],
        submitRef: findRef(snap, 'button "Submit form"'),
      }
    );
    assert.deepEqual(result, { ok: true, filled: 7, submitted: true, url: url("form-fill") });
    const text = await extractText();
    for (const expected of [
      "name=Ada",
      "bio=pioneer",
      "agree=true",
      "plan=pro",
      "color=b",
      "tags=a,c",
      "notes=first programmer",
    ]) {
      assert.ok(text.includes(expected), `expected ${JSON.stringify(expected)} in: ${text}`);
    }
  });

  await t.test("fill_form rejects an unknown ref before any field changes", async () => {
    await driver.callTool("navigate", { url: url("form-fill"), waitUntil: "load" });
    const snap = await snapshot();
    const err = await driver.callExpectingError("fill_form", {
      fields: [
        { ref: findRef(snap, 'textbox "Name"'), value: "ShouldNotLand" },
        { ref: "e999", value: "x" },
      ],
      submitRef: findRef(snap, 'button "Submit form"'),
    });
    assert.match(err, /Unknown ref: e999/);
    // The valid field was not touched either: submitting by selector now
    // renders the initial empty values.
    await driver.callTool("click", { selector: "#ff-send" });
    const text = await extractText();
    assert.ok(!text.includes("ShouldNotLand"), text);
    assert.match(text, /name= bio=/);
  });

  await t.test("fill_form names the field and the filled count on a type mismatch", async () => {
    await driver.callTool("navigate", { url: url("form-fill"), waitUntil: "load" });
    const snap = await snapshot();
    const agreeRef = findRef(snap, 'checkbox "Agree"');
    const err = await driver.callExpectingError("fill_form", {
      fields: [
        { ref: findRef(snap, 'textbox "Name"'), value: "Ada" },
        { ref: agreeRef, value: "yes" },
      ],
      submitRef: findRef(snap, 'button "Submit form"'),
    });
    assert.match(err, new RegExp(`field 1 \\(ref=${agreeRef}\\) failed after 1 field\\(s\\) were filled`));
    assert.match(err, /boolean/);
    // The submit click never happened, so the on-load render is unchanged.
    assert.ok(!(await extractText()).includes("name=Ada"));
  });

  await t.test("fill_form: a failing submit click names the submitRef and the filled count", async () => {
    await driver.callTool("navigate", { url: url("form-fill"), waitUntil: "load" });
    const snap = await snapshot();
    const submitRef = findRef(snap, "Disabled submit");
    const err = await driver.callExpectingError("fill_form", {
      fields: [{ ref: findRef(snap, 'textbox "Name"'), value: "Ada" }],
      submitRef,
      timeoutMs: 2000,
    });
    assert.match(err, new RegExp(`submitRef ${submitRef} failed after 1 field\\(s\\) were filled`), err);
    // The field really was filled before the submit failed: submitting by
    // selector now renders it.
    await driver.callTool("click", { selector: "#ff-send" });
    assert.ok((await extractText()).includes("name=Ada"));
  });

  await t.test("fill_form: range inputs and contenteditable=false are not fillable fields", async () => {
    await driver.callTool("navigate", { url: url("form-fill"), waitUntil: "load" });
    const snap = await snapshot();
    const levelRef = findRef(snap, '"Level"');
    const rangeErr = await driver.callExpectingError("fill_form", {
      fields: [{ ref: levelRef, value: true }],
    });
    assert.match(rangeErr, /not a fillable form field/, rangeErr);
    assert.ok(!/needs a string value/.test(rangeErr), `range must not be misclassified as text: ${rangeErr}`);

    const lockedRef = findRef(await snapshot(), '"Locked"');
    const lockedErr = await driver.callExpectingError("fill_form", {
      fields: [{ ref: lockedRef, value: "typed" }],
    });
    assert.match(lockedErr, /not a fillable form field/, lockedErr);
  });

  await t.test("fill_form: an empty array clears a multiple select", async () => {
    await driver.callTool("navigate", { url: url("form-fill"), waitUntil: "load" });
    const snap = await snapshot();
    await driver.callJson("fill_form", {
      fields: [{ ref: findRef(snap, '"Tags"'), value: ["a", "c"] }],
      submitRef: findRef(snap, 'button "Submit form"'),
    });
    assert.ok((await extractText()).includes("tags=a,c"));
    const snap2 = await snapshot();
    await driver.callJson("fill_form", {
      fields: [{ ref: findRef(snap2, '"Tags"'), value: [] }],
      submitRef: findRef(snap2, 'button "Submit form"'),
    });
    assert.match(await extractText(), /tags= notes=/, "[] cleared every selection");
  });

  await t.test("run_steps runs a known sequence in one call", async () => {
    const result = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("api-action"), waitUntil: "load" } },
        { tool: "wait_for_selector", arguments: { selector: "#load" } },
        { tool: "click", arguments: { selector: "#load" } },
        { tool: "extract_text", arguments: {} },
      ],
    });
    assert.equal(result.completed, 4);
    assert.equal(result.failed, 0);
    assert.deepEqual(
      result.results.map((r) => [r.index, r.tool, r.ok]),
      [
        [0, "navigate", true],
        [1, "wait_for_selector", true],
        [2, "click", true],
        [3, "extract_text", true],
      ]
    );
    assert.ok(result.results.every((r) => typeof r.durationMs === "number" && r.durationMs >= 0));
    // A JSON-text step result is embedded as parsed JSON, not a string.
    assert.deepEqual(result.results[0].result, { ok: true, url: url("api-action"), status: 200 });
    // A raw-text step stays a string.
    assert.match(String(result.results[3].result), /API action/);
    assert.match(String(result.results[3].result), /Load item/);
  });

  await t.test("run_steps replaces an image step result with a placeholder note", async () => {
    const result = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("api-action"), waitUntil: "load" } },
        { tool: "screenshot", arguments: {} },
      ],
    });
    assert.equal(result.completed, 2);
    const shot = result.results[1].result;
    assert.equal(typeof shot, "string");
    assert.match(String(shot), /image content from "screenshot" omitted/);
    assert.ok(String(shot).length < 500, "the placeholder must not carry the base64");
    assert.ok(!String(shot).includes("iVBOR"), "no PNG base64 leaked into the batch result");
  });

  await t.test("run_steps replaces pdf/download binary step results with placeholders, not base64", async () => {
    const withPdf = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("api-action"), waitUntil: "load" } },
        { tool: "pdf", arguments: {} },
      ],
    });
    assert.equal(withPdf.completed, 2, JSON.stringify(withPdf));
    const pdfResult = withPdf.results[1].result;
    assert.equal(typeof pdfResult, "string");
    assert.match(String(pdfResult), /pdf content omitted/);
    assert.ok(String(pdfResult).length < 500, "the placeholder must not carry the base64");
    assert.ok(!JSON.stringify(withPdf).includes("contentBase64"), "no PDF base64 retained in the batch");

    const withDownload = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("download"), waitUntil: "load" } },
        { tool: "click", arguments: { selector: "#dl" } },
        { tool: "download_file", arguments: {} },
      ],
    });
    assert.equal(withDownload.completed, 3, JSON.stringify(withDownload));
    assert.match(String(withDownload.results[2].result), /download_file content omitted/);
    assert.ok(!JSON.stringify(withDownload).includes("contentBase64"), "no file base64 retained in the batch");

    // An error-shaped download_file result (no contentBase64) passes
    // through as the object it is, not the placeholder string.
    const broken = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("download"), waitUntil: "load" } },
        { tool: "click", arguments: { selector: "#broken" } },
        { tool: "download_file", arguments: {} },
      ],
    });
    assert.equal(broken.completed, 3, JSON.stringify(broken));
    const brokenResult = broken.results[2].result as { error?: string; filename?: string; sizeBytes?: number };
    assert.equal(typeof brokenResult, "object");
    assert.match(brokenResult.error ?? "", /failed or was cancelled/);
    assert.equal(brokenResult.filename, "broken.txt");
    assert.equal(brokenResult.sizeBytes, 0);
    assert.ok(!("contentBase64" in brokenResult));
  });

  await t.test("run_steps keeps raw-text results as strings, even when JSON-parseable or empty", async () => {
    const numeric = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("number-text"), waitUntil: "load" } },
        { tool: "extract_text", arguments: {} },
      ],
    });
    assert.equal(numeric.results[1].result, "123", 'the string "123", not the number 123');

    const blank = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("blank"), waitUntil: "load" } },
        { tool: "extract_text", arguments: {} },
      ],
    });
    assert.equal(blank.results[1].result, "", "an empty text result stays an empty string");

    const markdown = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [
        { tool: "navigate", arguments: { url: url("number-text"), waitUntil: "load" } },
        { tool: "extract_markdown", arguments: {} },
      ],
    });
    assert.equal(markdown.results[1].result, "123", 'extract_markdown is raw text too: the string "123", not 123');
  });

  await t.test("run_steps stops at the first failure by default, and continues with stopOnError false", async () => {
    const failingSteps = [
      { tool: "navigate", arguments: { url: url("api-action"), waitUntil: "load" } },
      { tool: "click", arguments: { selector: "#does-not-exist", timeoutMs: 300 } },
      { tool: "extract_text", arguments: {} },
    ];

    const stopped = await driver.callJson<RunStepsResult>("run_steps", { steps: failingSteps });
    assert.equal(stopped.completed, 1);
    assert.equal(stopped.failed, 1);
    assert.equal(stopped.results.length, 2, "the third step must not run");
    assert.equal(stopped.results[1].ok, false);
    assert.match(stopped.results[1].error ?? "", /Timeout 300ms exceeded/);

    const continued = await driver.callJson<RunStepsResult>("run_steps", {
      steps: failingSteps,
      stopOnError: false,
    });
    assert.equal(continued.completed, 2);
    assert.equal(continued.failed, 1);
    assert.equal(continued.results.length, 3, "the third step runs despite the failure");
    assert.equal(continued.results[2].ok, true);
    assert.match(String(continued.results[2].result), /API action/);
  });

  await t.test("run_steps rejects nesting and reports bad steps per step", async () => {
    const nested = await driver.callJson<RunStepsResult>("run_steps", {
      steps: [{ tool: "run_steps", arguments: { steps: [{ tool: "list_tabs", arguments: {} }] } }],
    });
    assert.equal(nested.completed, 0);
    assert.equal(nested.failed, 1);
    assert.match(nested.results[0].error ?? "", /cannot call itself|nested/i);

    const bad = await driver.callJson<RunStepsResult>("run_steps", {
      stopOnError: false,
      steps: [
        { tool: "wait_for_selector", arguments: { selector: 42 } },
        { tool: "no_such_tool", arguments: {} },
        // ALLOW_COOKIES is off in this harness, so the gated tool is not
        // registered at all — unknown to a step, as it is to tools/list.
        { tool: "get_cookies", arguments: {} },
        // Empty/non-token filter values are validation errors, not
        // plausible-looking empty results (or a full timeout wait).
        { tool: "get_traffic", arguments: { resourceType: "" } },
        { tool: "wait_for_response", arguments: { urlContains: "/x", method: "GE T" } },
      ],
    });
    assert.equal(bad.completed, 0);
    assert.equal(bad.failed, 5);
    assert.match(bad.results[0].error ?? "", /Invalid arguments for "wait_for_selector".*selector/);
    assert.match(bad.results[1].error ?? "", /Unknown tool: no_such_tool/);
    assert.match(bad.results[2].error ?? "", /Unknown tool: get_cookies/);
    assert.match(bad.results[3].error ?? "", /Invalid arguments for "get_traffic".*resourceType/);
    assert.match(bad.results[4].error ?? "", /Invalid arguments for "wait_for_response".*method/);
  });

  await t.test(
    "wait_for_response resolves after a click, honors sinceId, and times out naming the filter",
    async () => {
      await driver.callTool("navigate", { url: url("api-action"), waitUntil: "load" });
      await driver.callTool("click", { selector: "#load" });
      const first = await driver.callJson<TrafficEntryShape>("wait_for_response", {
        urlContains: "/api/item",
        timeoutMs: 5000,
      });
      assert.equal(first.status, 200);
      assert.equal(first.method, "GET");
      assert.ok(first.url.includes("/api/item"), first.url);
      assert.equal(typeof first.id, "number");

      const body = await driver.callJson<{ body: string }>("get_response_body", { id: first.id });
      assert.deepEqual(JSON.parse(body.body), FIXTURE_API_BODY);

      // The response above is excluded by sinceId: nothing new arrives, so
      // the wait times out naming the filter it waited on.
      const excluded = await driver.callExpectingError("wait_for_response", {
        urlContains: "/api/item",
        sinceId: first.id,
        timeoutMs: 300,
      });
      assert.match(excluded, /timed out after 300ms/);
      assert.match(excluded, /\/api\/item/);

      // A fresh fetch resolves with a newer id (method filter is case-insensitive).
      await driver.callTool("click", { selector: "#load" });
      const second = await driver.callJson<TrafficEntryShape>("wait_for_response", {
        urlContains: "/api/item",
        sinceId: first.id,
        method: "get",
        status: 200,
        timeoutMs: 5000,
      });
      assert.ok(second.id > first.id, `expected a newer entry, got id ${second.id} after ${first.id}`);

      const timeout = await driver.callExpectingError("wait_for_response", {
        urlContains: "/api/never",
        timeoutMs: 300,
      });
      assert.match(timeout, /timed out after 300ms.*\/api\/never/);
    }
  );

  await t.test("wait_for_response never returns a half-recorded entry (chunked body still streaming)", async () => {
    await driver.callTool("navigate", { url: url("chunked-page"), waitUntil: "load" });
    // Poll until the response listener has set the status: it records
    // status BEFORE headers and the body-read size, while the chunked
    // stream is still open. A wait landing in that window must still
    // return the completed entry (same completion as the subscribe path).
    await eventually(async () => {
      const traffic = await driver.callJson<TrafficResult>("get_traffic", { urlContains: "/chunked-slow" });
      return traffic.requests.some((r) => r.status === 200) ? true : undefined;
    }, "the chunked response status to be recorded");
    const entry = await driver.callJson<TrafficEntryShape>("wait_for_response", {
      urlContains: "/chunked-slow",
      timeoutMs: 5000,
    });
    assert.equal(entry.status, 200);
    assert.match(entry.mimeType ?? "", /text\/plain/);
    assert.equal(entry.decodedSizeBytes, 11, "the completed entry carries the measured decoded size");
  });

  await t.test("get_traffic filters by method, status range, failures, sinceId and MIME type", async () => {
    await driver.callTool("navigate", { url: url("api-action"), waitUntil: "load" });
    await driver.callTool("clear_traffic");
    await driver.callTool("click", { selector: "#load-missing" });
    const missing = await driver.callJson<TrafficEntryShape>("wait_for_response", {
      urlContains: "/api/missing",
      status: 404,
      timeoutMs: 5000,
    });
    await driver.callTool("click", { selector: "#load" });
    const item = await driver.callJson<TrafficEntryShape>("wait_for_response", {
      urlContains: "/api/item",
      timeoutMs: 5000,
    });

    const all = await driver.callJson<TrafficResult>("get_traffic", {});
    const byMethod = await driver.callJson<TrafficResult>("get_traffic", { method: "get" });
    assert.equal(byMethod.totalRequests, all.tabTotalRequests, "every logged request here is a GET");
    assert.ok(byMethod.requests.every((r) => r.method === "GET"));
    assert.equal((await driver.callJson<TrafficResult>("get_traffic", { method: "POST" })).totalRequests, 0);

    const okOnly = await driver.callJson<TrafficResult>("get_traffic", { statusMin: 200, statusMax: 299 });
    assert.ok(
      okOnly.requests.length > 0 && okOnly.requests.every((r) => (r.status ?? 0) >= 200 && (r.status ?? 0) <= 299)
    );
    assert.ok(!okOnly.requests.some((r) => r.url.includes("/api/missing")));

    const failed = await driver.callJson<TrafficResult>("get_traffic", { failedOnly: true });
    assert.ok(failed.requests.every((r) => r.failure !== undefined || (r.status ?? 0) >= 400));
    assert.ok(failed.requests.some((r) => r.id === missing.id && r.status === 404));

    const since = await driver.callJson<TrafficResult>("get_traffic", { sinceId: missing.id });
    assert.ok(since.requests.every((r) => r.id > missing.id));
    assert.ok(since.requests.some((r) => r.id === item.id));

    // MIME filtering is asserted on the /api/missing response rather than
    // /api/item: this session fetched /api/item in earlier subtests, and a
    // cache-revalidated response can come back without a content-type.
    const html = await driver.callJson<TrafficResult>("get_traffic", { mimeContains: "HTML" });
    assert.equal(html.totalRequests, 1);
    assert.equal(html.requests[0].id, missing.id);
    assert.match(html.requests[0].mimeType ?? "", /text\/html/);
    // The summary describes the filtered set; tabTotalRequests counts all.
    assert.equal(html.summary.totalRequests, html.totalRequests);
    assert.ok(html.tabTotalRequests > html.totalRequests);

    const combined = await driver.callJson<TrafficResult>("get_traffic", {
      urlContains: "/api/item",
      method: "GET",
      statusMin: 200,
      statusMax: 200,
    });
    assert.equal(combined.totalRequests, 1);
    assert.equal(combined.requests[0].id, item.id);

    assert.match(
      await driver.callExpectingError("get_traffic", { statusMin: 300, statusMax: 200 }),
      /statusMin \(300\) must be <= statusMax \(200\)/
    );
  });

  await t.test("extract_metadata returns the page's self-description, counting bad JSON-LD", async () => {
    await driver.callTool("navigate", { url: url("metadata"), waitUntil: "load" });
    const meta = await driver.callJson<{
      url: string;
      title: string;
      description: string;
      canonical: string;
      lang: string;
      charset: string;
      robots: string;
      openGraph: Record<string, string>;
      twitter: Record<string, string>;
      jsonLd: unknown[];
      jsonLdErrors: number;
      feeds: { href: string; type: string; title: string }[];
      icons: string[];
      headings: { level: number; text: string }[];
    }>("extract_metadata");
    assert.equal(meta.url, url("metadata"));
    assert.equal(meta.title, "Metadata fixture title");
    assert.equal(meta.description, "A fixture description");
    assert.equal(meta.canonical, url("canonical-target"));
    assert.equal(meta.lang, "en");
    assert.match(meta.charset, /utf-8/i);
    assert.equal(meta.robots, "index,follow");
    assert.deepEqual(meta.openGraph, {
      title: "OG Title",
      description: "OG Description",
      type: "website",
      url: url("metadata"), // the fixture's relative og:url, resolved absolute
    });
    assert.deepEqual(meta.twitter, { card: "summary", title: "Twitter Title" });
    assert.deepEqual(meta.jsonLd, [{ "@context": "https://schema.org", "@type": "WebSite", name: "Fixture Site" }]);
    assert.equal(meta.jsonLdErrors, 1);
    assert.deepEqual(meta.feeds, [
      { href: url("feed.xml"), type: "application/rss+xml", title: "RSS feed" },
      { href: url("feed.atom"), type: "application/atom+xml", title: "Atom feed" },
    ]);
    assert.deepEqual(meta.icons, [url("favicon.ico"), url("apple-icon.png")]);
    assert.deepEqual(meta.headings, [
      { level: 1, text: "Main heading" },
      { level: 2, text: "Second heading" },
      { level: 3, text: "Third heading" },
    ]);
  });

  await t.test("extract_table returns JSON, CSV and Markdown forms, and errors with no table", async () => {
    await driver.callTool("navigate", { url: url("tables"), waitUntil: "load" });

    const first = await driver.callJson<{
      tables: number;
      index: number;
      headers: string[];
      rows: string[][];
      totalRows: number;
      truncated: boolean;
    }>("extract_table", {});
    assert.equal(first.tables, 2);
    assert.equal(first.index, 0);
    assert.deepEqual(first.headers, ["Name", "City", "Quote"]);
    assert.deepEqual(first.rows, [
      ["Alice", "New York, NY", 'He said "hi"'],
      ["Bob", "a|b", "plain"],
      ["Spanning cell", "Spanning cell", "end"],
    ]);
    assert.equal(first.totalRows, 3);
    assert.equal(first.truncated, false);

    const second = await driver.callJson<{ headers: string[]; rows: string[][]; totalRows: number }>("extract_table", {
      index: 1,
    });
    assert.deepEqual(second.headers, []);
    assert.deepEqual(second.rows, [
      ["one", "two"],
      ["three", "four"],
    ]);
    assert.equal(second.totalRows, 2);

    const limited = await driver.callJson<{ rows: string[][]; totalRows: number; truncated: boolean }>(
      "extract_table",
      { maxRows: 1 }
    );
    assert.equal(limited.rows.length, 1);
    assert.equal(limited.totalRows, 3);
    assert.equal(limited.truncated, true);

    // By ref: the first <table> element in the snapshot.
    const ref = findRef(await snapshot(), "table");
    const byRef = await driver.callJson<{ headers: string[]; index: number }>("extract_table", { ref });
    assert.deepEqual(byRef.headers, ["Name", "City", "Quote"]);
    assert.equal(byRef.index, 0);

    const csv = (await driver.callTool("extract_table", { format: "csv" })).content[0]?.text ?? "";
    const csvLines = csv.split("\r\n");
    assert.equal(csvLines[0], "Name,City,Quote");
    assert.equal(csvLines[1], 'Alice,"New York, NY","He said ""hi"""');

    const markdown = (await driver.callTool("extract_table", { format: "markdown" })).content[0]?.text ?? "";
    assert.match(markdown, /\| Name \| City \| Quote \|/);
    assert.match(markdown, /\| --- \| --- \| --- \|/);
    assert.ok(markdown.includes("a\\|b"), markdown);

    assert.match(
      await driver.callExpectingError("extract_table", { index: 5 }),
      /no table found at index 5 \(2 table\(s\)/
    );

    await driver.callTool("navigate", { url: url("api-action"), waitUntil: "load" });
    assert.match(await driver.callExpectingError("extract_table", {}), /no table found at index 0 \(0 table\(s\)/);
  });

  await t.test(
    "extract_table: last thead row is the header, rowspan carries down, nested tables stay out",
    async () => {
      await driver.callTool("navigate", { url: url("tables-complex"), waitUntil: "load" });
      const grouped = await driver.callJson<{ headers: string[]; rows: string[][]; totalRows: number }>(
        "extract_table",
        {
          index: 0,
        }
      );
      assert.deepEqual(grouped.headers, ["Cat", "Val"], "the second thead row names the columns");
      assert.deepEqual(grouped.rows, [
        ["Food", "10"],
        ["Food", "20"],
        ["only", ""],
      ]);
      assert.equal(grouped.totalRows, 3, "both thead rows are excluded from the body count");

      // Tables in document order: grouped, nested-outer, nested-inner. The
      // outer table's cell text excludes the nested table's cells.
      const outer = await driver.callJson<{ headers: string[]; rows: string[][] }>("extract_table", { index: 1 });
      assert.deepEqual(outer.headers, ["Item", "Detail"]);
      assert.equal(outer.rows.length, 1);
      assert.equal(outer.rows[0][0], "Outer");
      assert.match(outer.rows[0][1] ?? "", /before/);
      assert.match(outer.rows[0][1] ?? "", /after/);
      assert.ok(!(outer.rows[0][1] ?? "").includes("inner1"), outer.rows[0][1]);
    }
  );
});
