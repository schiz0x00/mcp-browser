// Focused checks for the YAML overlay contract: env wins over file, nested
// tables are rejected, scalars serialize to strings. Also exercises the
// hand-rolled Prometheus rendering so a lazy metrics change can't silently
// break the exposition format.

import test from "node:test";
import assert from "node:assert/strict";
import { applyYamlOverlayFromString } from "./cli";
import * as metrics from "./metrics";

function withEnv(patch: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("YAML overlay: fills env keys that are unset", () => {
  withEnv({ P5_YAML_A: undefined, P5_YAML_B: undefined }, () => {
    applyYamlOverlayFromString("P5_YAML_A: hello\nP5_YAML_B: 42\n");
    assert.equal(process.env.P5_YAML_A, "hello");
    assert.equal(process.env.P5_YAML_B, "42");
  });
});

test("YAML overlay: env wins per-key when both are present", () => {
  withEnv({ P5_YAML_C: "from-env" }, () => {
    applyYamlOverlayFromString("P5_YAML_C: from-file\n");
    assert.equal(process.env.P5_YAML_C, "from-env");
  });
});

test("YAML overlay: booleans serialize to canonical strings config.ts parseBool accepts", () => {
  withEnv({ P5_YAML_BOOL: undefined }, () => {
    applyYamlOverlayFromString("P5_YAML_BOOL: true\n");
    assert.equal(process.env.P5_YAML_BOOL, "true");
  });
});

test("YAML overlay: rejects nested tables (env is a flat namespace)", () => {
  assert.throws(
    () => applyYamlOverlayFromString("tls:\n  enabled: true\n"),
    /nested tables are not supported/
  );
});

test("YAML overlay: rejects a top-level array/scalar (must be a map)", () => {
  assert.throws(() => applyYamlOverlayFromString("- one\n- two\n"), /must be a top-level YAML map/);
});

// --- metrics (hand-rolled Prometheus text) ---------------------------------

test("metrics.render: emits HELP/TYPE lines for every registered metric", () => {
  const out = metrics.render();
  for (const name of [
    "mcp_tool_calls_total",
    "mcp_ssrf_blocks_total",
    "mcp_rate_limit_hits_total",
    "mcp_browser_reconnects_total",
    "mcp_download_bytes_total",
    "mcp_sessions_active",
    "mcp_tool_duration_seconds",
  ]) {
    assert.match(out, new RegExp(`# HELP ${name} `), `expected HELP line for ${name}`);
    assert.match(out, new RegExp(`# TYPE ${name} `), `expected TYPE line for ${name}`);
  }
});

test("metrics.Counter: increments by tool+status label", () => {
  metrics.toolCalls.inc({ tool: "selftest_probe", status: "ok" });
  metrics.toolCalls.inc({ tool: "selftest_probe", status: "ok" });
  metrics.toolCalls.inc({ tool: "selftest_probe", status: "error" });
  const out = metrics.render();
  assert.match(out, /mcp_tool_calls_total\{status="ok",tool="selftest_probe"\} 2/);
  assert.match(out, /mcp_tool_calls_total\{status="error",tool="selftest_probe"\} 1/);
});

test("metrics.Histogram: observes into the correct buckets and _sum/_count", () => {
  metrics.toolDurationSeconds.observe({ tool: "selftest_hist" }, 0.02);
  metrics.toolDurationSeconds.observe({ tool: "selftest_hist" }, 0.4);
  const out = metrics.render();
  // 0.02 lands in every bucket >= 0.025; 0.4 lands in >= 0.5. Sanity-check
  // one bucket that contains both and one that contains only 0.02.
  assert.match(out, /mcp_tool_duration_seconds_bucket\{tool="selftest_hist",le="0.5"\} 2/);
  assert.match(out, /mcp_tool_duration_seconds_bucket\{tool="selftest_hist",le="0.025"\} 1/);
  assert.match(out, /mcp_tool_duration_seconds_count\{tool="selftest_hist"\} 2/);
});
