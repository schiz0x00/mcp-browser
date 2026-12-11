// Mixed gate quadrant the other suites miss: ALLOW_EVALUATE on,
// ALLOW_COOKIES off, PROFILE_DIR set. evaluate must register; every
// cookie/storage/profile tool must stay ABSENT (profiles additionally
// require ALLOW_COOKIES, so a PROFILE_DIR alone must not register them
// and thereby bypass the cookie gate). Own process: config is frozen.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarness } from "./harness";
import { connect } from "./mcp-client";

interface RunStepsResult {
  results: { tool: string; ok: boolean; error?: string }[];
}

test("mcp-browser e2e: evaluate-on / cookies-off / PROFILE_DIR-set gate quadrant", async (t) => {
  const root = await fsp.mkdtemp(join(tmpdir(), "mcp-browser-gates-e2e-"));
  t.after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });
  const harness = await startHarness({
    env: { ALLOW_EVALUATE: "true", ALLOW_COOKIES: "false", PROFILE_DIR: join(root, "profiles") },
  });
  t.after(() => harness.teardown());
  const driver = await connect({ url: harness.mcpUrl, apiKey: harness.apiKey });
  t.after(async () => {
    await driver.close().catch(() => {});
    await harness.teardown();
  });

  const names = await driver.listToolNames();
  assert.ok(names.includes("evaluate"), "evaluate registers with ALLOW_EVALUATE=true");
  for (const gated of [
    "set_cookies",
    "get_cookies",
    "save_state",
    "load_state",
    "get_storage",
    "set_storage",
    "save_profile",
    "load_profile",
    "list_profiles",
    "delete_profile",
  ]) {
    assert.ok(!names.includes(gated), `${gated} must not register while ALLOW_COOKIES is off`);
  }
  assert.equal(names.length, 56, "55 base tools + evaluate, nothing else");

  // run_steps dispatch honours the same gates: gated-off tools are
  // "Unknown tool" steps, exactly as absent from tools/list.
  const steps = await driver.callJson<RunStepsResult>("run_steps", {
    stopOnError: false,
    steps: [
      { tool: "load_profile", arguments: { name: "main" } },
      { tool: "set_cookies", arguments: { cookies: [{ name: "sid", value: "x", domain: "a.example" }] } },
    ],
  });
  assert.equal(steps.results.length, 2);
  for (const step of steps.results) {
    assert.equal(step.ok, false, `${step.tool} step must fail`);
    assert.match(step.error ?? "", /Unknown tool/, `${step.tool}: ${step.error}`);
  }
});
