// Persisted profiles end to end (PROFILE_DIR + ALLOW_COOKIES): save in
// one session, load in another and see cookie + localStorage; list shows
// metadata only; bad names rejected; the MAX_PROFILES cap; a symlink at
// the profile path refused; delete.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarness } from "./harness";
import { connect, type Driver } from "./mcp-client";

const COOKIE_SECRET = "profile-cookie-secret";
const STORAGE_SECRET = "profile-storage-secret";

interface ProfileInfo {
  name: string;
  savedAt: string;
  sizeBytes: number;
  cookies: number;
  origins: number;
}

test("mcp-browser e2e: persisted profiles", async (t) => {
  const root = await fsp.mkdtemp(join(tmpdir(), "mcp-browser-profiles-e2e-"));
  const profileDir = join(root, "profiles");
  t.after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });
  const harness = await startHarness({
    env: { ALLOW_COOKIES: "true", ALLOW_EVALUATE: "true", PROFILE_DIR: profileDir, MAX_PROFILES: "2" },
  });
  t.after(() => harness.teardown());
  const driver: Driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });
  const url = (path: string) => `${harness.fixtureUrl}${path}`;

  await t.test("profile tools are registered with ALLOW_COOKIES + PROFILE_DIR", async () => {
    const names = await driver.listToolNames();
    for (const tool of ["save_profile", "load_profile", "list_profiles", "delete_profile"]) {
      assert.ok(names.includes(tool), `${tool} should be listed`);
    }
    // Every registered tool's annotations must agree with the EXPECTED
    // read-only classification — hardcoded here, never derived from the
    // production READ_ONLY_TOOLS set, so misclassifying a tool there
    // (annotating it read-only AND non-destructive) fails this test.
    // This harness registers the full surface (both gates + profiles).
    const EXPECTED_READ_ONLY = new Set([
      "get_traffic",
      "get_websocket_messages",
      "get_response_body",
      "wait_for_response",
      "query_elements",
      "get_dialogs",
      "extract_metadata",
      "extract_table",
      "wait_for_selector",
      "snapshot",
      "wait_for_ref",
      "wait_for_text",
      "wait_for_load_state",
      "get_html",
      "extract_text",
      "extract_markdown",
      "console_log",
      "list_tabs",
      "screenshot",
      "download_file",
      "pdf",
      "get_cookies",
      "save_state",
      "list_request_rules",
      "export_har",
      "discover_api",
      "export_request",
      "audit_page",
      "performance_metrics",
      "get_storage",
      "list_profiles",
      "get_session_log",
    ]);
    const annotations = await driver.listToolAnnotations();
    assert.deepEqual(Object.keys(annotations).sort(), [...names].sort(), "an annotation entry per tool");
    const annotatedReadOnly = Object.entries(annotations)
      .filter(([, ann]) => ann.readOnlyHint === true)
      .map(([name]) => name)
      .sort();
    assert.deepEqual(annotatedReadOnly, [...EXPECTED_READ_ONLY].sort());
    for (const [name, ann] of Object.entries(annotations)) {
      assert.equal(ann.readOnlyHint, EXPECTED_READ_ONLY.has(name), `${name}: readOnlyHint`);
      assert.equal(ann.destructiveHint, !EXPECTED_READ_ONLY.has(name), `${name}: destructiveHint`);
    }
    assert.equal(annotations["evaluate"]?.readOnlyHint, false, "evaluate is destructive, gated surface included");
    // Every registered tool has a session-log summarizer decision (an
    // allowlist entry or a special handler) — a new tool registered
    // without one would silently record nothing.
    const { summarizableTools } = await import("../session-log.js");
    const summarizable = new Set(summarizableTools());
    for (const name of names) {
      assert.ok(summarizable.has(name), `${name} has no summarizer decision`);
    }
  });

  await t.test("save in one session, load in another: cookie and localStorage come back", async () => {
    await driver.callTool("navigate", { url: url(""), waitUntil: "load" });
    await driver.callTool("set_cookies", {
      cookies: [{ name: "sid", value: COOKIE_SECRET, domain: "127.0.0.1", httpOnly: true, sameSite: "Lax" }],
    });
    await driver.callTool("set_storage", { kind: "local", entries: { tok: STORAGE_SECRET } });

    const saved = await driver.callJson<ProfileInfo & { ok: boolean }>("save_profile", { name: "main" });
    assert.equal(saved.ok, true);
    assert.equal(saved.name, "main");
    assert.ok(saved.cookies >= 1);
    assert.equal(saved.origins, 1);
    assert.ok(saved.sizeBytes > 0);
    assert.ok(!JSON.stringify(saved).includes(COOKIE_SECRET), "the save result must not carry the state");

    const listed = await driver.callJson<ProfileInfo[]>("list_profiles");
    const entry = listed.find((p) => p.name === "main");
    assert.ok(entry, JSON.stringify(listed));
    assert.ok(entry.cookies >= 1 && entry.origins === 1);
    assert.ok(!Number.isNaN(Date.parse(entry.savedAt)));
    assert.ok(
      !JSON.stringify(listed).includes(COOKIE_SECRET) && !JSON.stringify(listed).includes(STORAGE_SECRET),
      "listings never carry contents"
    );

    const other = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
    try {
      assert.deepEqual(await other.callJson("get_cookies"), [], "the second session starts empty");
      await other.callTool("navigate", { url: url(""), waitUntil: "load" });
      const before = await other.callJson<{ entries: Record<string, string>; total: number }>("get_storage", {
        kind: "local",
      });
      assert.equal(before.total, 0);

      const loaded = await other.callJson<{ ok: boolean; cookies: number; localStorageEntries: number }>(
        "load_profile",
        { name: "main" }
      );
      assert.equal(loaded.ok, true);
      assert.ok(loaded.cookies >= 1);
      assert.ok(loaded.localStorageEntries >= 1);

      const cookies = await other.callJson<{ name: string; value: string }[]>("get_cookies");
      assert.equal(cookies.find((c) => c.name === "sid")?.value, COOKIE_SECRET);
      const storage = await other.callJson<{ entries: Record<string, string> }>("get_storage", {
        kind: "local",
        key: "tok",
      });
      assert.equal(storage.entries.tok, STORAGE_SECRET);
    } finally {
      await other.close();
    }
  });

  await t.test("a corrupt profile fails load_profile and leaves the session's state untouched", async () => {
    await fsp.writeFile(join(profileDir, "corrupt.json"), "{not json", { mode: 0o600 });
    try {
      assert.match(
        await driver.callExpectingError("load_profile", { name: "corrupt" }),
        /not valid JSON|storage state/i
      );
      const cookies = await driver.callJson<{ name: string; value: string }[]>("get_cookies");
      assert.equal(
        cookies.find((c) => c.name === "sid")?.value,
        COOKIE_SECRET,
        "the sid cookie survives a corrupt load"
      );
      const storage = await driver.callJson<{ entries: Record<string, string> }>("get_storage", {
        kind: "local",
        key: "tok",
      });
      assert.equal(storage.entries.tok, STORAGE_SECRET, "localStorage survives a corrupt load");
    } finally {
      // MAX_PROFILES=2 in this harness: the planted file must not eat a
      // slot the next subtest's saves are counted against.
      await fsp.rm(join(profileDir, "corrupt.json"), { force: true });
    }
  });

  await t.test("bad names are rejected; the MAX_PROFILES cap is enforced; delete frees a slot", async () => {
    for (const bad of ["../evil", "Bad Name", "UPPER"]) {
      // No .catch(String): an unexpected SUCCESS must fail this test (its
      // payload contains "name" and would otherwise match the regex).
      const err = await driver.callExpectingError("save_profile", { name: bad });
      assert.match(err, /name|pattern|invalid/i, `${bad}: ${err}`);
      assert.ok(!(await fsp.readdir(profileDir)).includes(`${bad}.json`), `${bad} must not be written`);
    }
    await driver.callJson("save_profile", { name: "second" });
    // MAX_PROFILES=2 in this harness and "main" exists: a third distinct name is refused.
    assert.match(await driver.callExpectingError("save_profile", { name: "third" }), /MAX_PROFILES/);
    assert.deepEqual(await driver.callJson("delete_profile", { name: "second" }), {
      ok: true,
      name: "second",
      deleted: true,
    });
    await driver.callJson("save_profile", { name: "third" });
    assert.match(await driver.callExpectingError("delete_profile", { name: "nope" }), /Unknown profile/);
    await driver.callTool("delete_profile", { name: "third" });
  });

  await t.test("a symlink planted at the profile path is refused for load, save and delete", async () => {
    const outside = join(root, "outside.json");
    await fsp.writeFile(
      outside,
      JSON.stringify({ cookies: [{ name: "sid", value: "planted", domain: "127.0.0.1" }], origins: [] }),
      { mode: 0o600 }
    );
    await fsp.symlink(outside, join(profileDir, "planted.json"));

    assert.match(await driver.callExpectingError("load_profile", { name: "planted" }), /symbolic link/);
    assert.match(await driver.callExpectingError("save_profile", { name: "planted" }), /symbolic link/);
    assert.match(await driver.callExpectingError("delete_profile", { name: "planted" }), /symbolic link/);
    // The symlink and its target are untouched.
    assert.ok((await fsp.lstat(join(profileDir, "planted.json"))).isSymbolicLink());
    assert.match(await fsp.readFile(outside, "utf8"), /planted/);

    assert.deepEqual(await driver.callJson("delete_profile", { name: "main" }), {
      ok: true,
      name: "main",
      deleted: true,
    });
    assert.match(await driver.callExpectingError("load_profile", { name: "main" }), /Unknown profile/);
  });
});
