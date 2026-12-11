// Real end-to-end run of the ref-driven tools: snapshot -> ref -> mutate
// -> re-snapshot, against the same real-Chromium + local-fixture harness
// navigate.test.ts uses. See harness.ts's module comment for why "../server"
// isn't a top-level import here either (same startHarness() call does it).
//
// One shared harness + one shared MCP session across all cases (booting
// Chromium and the app is the expensive part), but each case re-navigates
// itself first — same rationale as navigate.test.ts — so a fresh snapshot's
// ref numbering (Playwright resets its internal ref counter on navigation,
// since it's scoped to the page's JS execution context) is predictable
// instead of depending on what an earlier case left behind.
import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, FIXTURE_MARKER, FIXTURE_CONSOLE_MARKER, FIXTURE_BODY_TEXT } from "./harness";
import { connect } from "./mcp-client";

/** Pulls the `[ref=...]` token off the first line containing `label` — the
 * same thing a model reading the snapshot text would do. Not anchored to a
 * bare `eN` shape: Playwright prefixes refs with `f<frameSeq>` after a
 * page's first-ever navigation (see browser.ts's REF_ATTR_RE comment). */
function findRef(snapshotText: string, label: string): string {
  const line = snapshotText.split("\n").find((l) => l.includes(label));
  assert.ok(line, `expected a line containing ${JSON.stringify(label)} in:\n${snapshotText}`);
  const m = /\[ref=([^\]]+)\]/.exec(line as string);
  assert.ok(m, `expected a [ref=...] on line: ${line}`);
  return (m as RegExpExecArray)[1];
}

test("mcp-browser e2e: accessibility snapshot + ref-driven interaction", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  await t.test("snapshot returns ref-annotated text (fresh nav starts at ref=e1)", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const result = await driver.callTool("snapshot", {});
    const text = result.content[0]?.text ?? "";
    assert.match(text, /\[ref=e1\]/, `expected a [ref=e1] line, got:\n${text}`);
    assert.match(text, /textbox "Username"/, `expected the fixture's labeled input, got:\n${text}`);
    assert.match(text, /button "Submit"/, `expected the fixture's button, got:\n${text}`);
  });

  await t.test("fill(ref) resolves to a real element; reusing the ref after it throws stale", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const snap = await driver.callTool("snapshot", {});
    const ref = findRef(snap.content[0]?.text ?? "", 'textbox "Username"');

    const fillResult = await driver.callTool("fill", { ref, value: "hello" });
    const payload = JSON.parse(fillResult.content[0]?.text ?? "{}");
    assert.equal(payload.ok, true);

    // fillRef() invalidates the snapshot on success — the *same* ref reused
    // for a second mutation must be rejected rather than silently re-queried
    // against a DOM that may have moved on.
    let threw: unknown;
    try {
      await driver.callTool("fill", { ref, value: "again" });
    } catch (err) {
      threw = err;
    }
    assert.ok(threw instanceof Error, "expected the second fill (stale ref) to throw");
    assert.match(String((threw as Error).message), /stale/i);
  });

  await t.test("click_ref clicks a real element (no CSS selector involved)", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const snap = await driver.callTool("snapshot", {});
    const ref = findRef(snap.content[0]?.text ?? "", 'button "Submit"');
    const result = await driver.callTool("click_ref", { ref });
    assert.equal(JSON.parse(result.content[0]?.text ?? "{}").ok, true);
  });

  await t.test("extract_text returns whitespace-normalized fixture body text", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const result = await driver.callTool("extract_text", {});
    const text = result.content[0]?.text ?? "";
    assert.ok(text.includes(FIXTURE_MARKER), `expected fixture marker in extracted text, got: ${text.slice(0, 300)}`);
    assert.ok(text.includes(FIXTURE_BODY_TEXT), `expected fixture paragraph text, got: ${text.slice(0, 300)}`);
  });

  await t.test("console_log returns the fixture's on-load console.log", async () => {
    await driver.callTool("navigate", { url: harness.fixtureUrl });
    const result = await driver.callTool("console_log", {});
    const events = JSON.parse(result.content[0]?.text ?? "[]") as Array<{ type: string; text: string }>;
    const found = events.find((e) => e.text === FIXTURE_CONSOLE_MARKER);
    assert.ok(
      found,
      `expected a console event with text ${JSON.stringify(FIXTURE_CONSOLE_MARKER)}, got: ${JSON.stringify(events)}`
    );
    assert.equal(found?.type, "log");
  });
});
