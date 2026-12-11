// Checks for the YAML overlay contract: env wins over file, nested
// tables are rejected, scalars serialize to strings. Also exercises the
// hand-rolled Prometheus rendering so a lazy metrics change can't silently
// break the exposition format.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.throws(() => applyYamlOverlayFromString("tls:\n  enabled: true\n"), /nested tables are not supported/);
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
    "mcp_resource_reads_total",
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

test("YAML overlay: reports the keys it saw; a bad file applies nothing", () => {
  withEnv({ P5_YAML_D: undefined, P5_YAML_E: undefined }, () => {
    assert.deepEqual(applyYamlOverlayFromString("P5_YAML_D: 1\nP5_YAML_E: two\n"), ["P5_YAML_D", "P5_YAML_E"]);
    assert.deepEqual(applyYamlOverlayFromString(""), []);
    assert.deepEqual(applyYamlOverlayFromString("# nothing but a comment\n"), []);
  });
  withEnv({ P5_YAML_F: undefined }, () => {
    assert.throws(() => applyYamlOverlayFromString("P5_YAML_F: early\nnested:\n  a: 1\n"), /nested tables/);
    assert.equal(process.env.P5_YAML_F, undefined, "keys before the bad one must not have been applied");
  });
});

test("YAML overlay: parse errors carry no config snippet (secrets must not reach stderr)", () => {
  const secret = "CONFIGSECRETTOKEN123";
  let message = "";
  try {
    applyYamlOverlayFromString(`API_KEY: ${secret}\nBROKEN: [unclosed\n`);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assert.match(message, /YAML parse error/);
  assert.ok(!message.includes(secret), `parse error leaked the config snippet: ${message}`);
  assert.ok(!message.includes("BROKEN"), `parse error leaked config lines: ${message}`);
});

test("YAML overlay: an empty env value does not count as set", () => {
  withEnv({ P5_YAML_G: "" }, () => {
    applyYamlOverlayFromString("P5_YAML_G: from-file\n");
    assert.equal(process.env.P5_YAML_G, "from-file");
  });
});

// --- the CLI as a process ----------------------------------------------------

const CLI = join(__dirname, "cli.js");
const KEY = "cli-test-secret-key-do-not-use-in-prod-0000";

function cli(args: string[], env: Record<string, string> = {}) {
  // A clean environment: nothing from the developer's shell leaks in.
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    timeout: 20000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const tempConfigDirs: string[] = [];
after(() => {
  for (const dir of tempConfigDirs) rmSync(dir, { recursive: true, force: true });
});

function configFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-browser-cli-"));
  tempConfigDirs.push(dir);
  const path = join(dir, "config.yaml");
  writeFileSync(path, contents);
  return path;
}

test("cli: --version, --help and unknown flags", () => {
  const version = cli(["--version"]);
  assert.equal(version.code, 0);
  // The reported version IS the package version (never a silent 0.0.0).
  const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version: string };
  assert.equal(version.stdout.trim(), pkg.version);
  const help = cli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--stdio/);
  const unknown = cli(["--nope"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /--nope/);
});

test("cli: --stdio with OTEL_EXPORTER_OTLP_ENDPOINT but no optional packages warns and still serves", () => {
  // The @opentelemetry packages are not dependencies, so with the endpoint
  // set the startup path deterministically takes the MODULE_NOT_FOUND
  // branch: warn-and-continue (never a crash), and stdio shutdown stays
  // clean when stdin closes.
  const init = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cli-test", version: "0" } },
  });
  const result = spawnSync(process.execPath, [CLI, "--stdio"], {
    env: {
      PATH: process.env.PATH ?? "",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/v1/traces",
    },
    input: `${init}\n`,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"serverInfo"/);
  assert.match(
    result.stderr,
    /OTEL_EXPORTER_OTLP_ENDPOINT is set but the optional @opentelemetry packages are not installed/
  );
});

test("cli: refuses to start over HTTP without a strong API key; stdio needs none", () => {
  const weak: Record<string, string>[] = [{}, { API_KEY: "short" }, { API_KEY: "change-me-to-a-long-random-string" }];
  for (const env of weak) {
    const result = cli(["--validate-config"], env);
    assert.equal(result.code, 1, JSON.stringify(env));
    assert.match(result.stderr, /API_KEY must be set/);
  }
  assert.equal(cli(["--validate-config"], { API_KEY: KEY }).code, 0);
  // A whitespace-padded key is canonicalized by trimming (header parsing
  // strips the padding too, so the padded spelling must not 401 forever);
  // a whitespace-only key trims to nothing and is refused.
  assert.equal(cli(["--validate-config"], { API_KEY: `  ${KEY}  ` }).code, 0);
  assert.equal(cli(["--validate-config"], { API_KEY: " ".repeat(40) }).code, 1);
  assert.equal(cli(["--validate-config", "--stdio"]).code, 0);
  assert.equal(cli(["--validate-config"], { MCP_TRANSPORT: "stdio" }).code, 0);
});

test("cli: invalid values fail fast with the variable named", () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ PORT: "70000" }, /PORT must be an integer between 1 and 65535/],
    [{ NAV_TIMEOUT_MS: "0" }, /NAV_TIMEOUT_MS/],
    [{ MAX_SESSIONS: "many" }, /MAX_SESSIONS/],
    [{ ALLOW_EVALUATE: "maybe" }, /ALLOW_EVALUATE must be a boolean/],
    [{ LOG_LEVEL: "loud" }, /LOG_LEVEL must be one of/],
    [{ MCP_TRANSPORT: "carrier-pigeon" }, /MCP_TRANSPORT must be one of/],
    [{ CDP_URL: "ftp://user:hunter2@host/" }, /CDP_URL must use/],
    [{ URL_ALLOWLIST: "." }, /URL_ALLOWLIST/],
  ];
  for (const [env, message] of cases) {
    const result = cli(["--validate-config"], { API_KEY: KEY, ...env });
    assert.equal(result.code, 1, JSON.stringify(env));
    assert.match(result.stderr, message);
    assert.ok(!result.stderr.includes("hunter2"), "credentials in a rejected value must not be echoed");
  }
});

test("cli: --print-config never prints secrets", () => {
  const result = cli(["--print-config"], { API_KEY: KEY, CDP_URL: "wss://user:hunter2@cdp.example/?token=tok123" });
  assert.equal(result.code, 0);
  const printed = JSON.parse(result.stdout) as { apiKey: string; cdpUrl: string; port: number };
  assert.equal(printed.apiKey, "[REDACTED]");
  assert.equal(printed.port, 3000);
  for (const secret of [KEY, "hunter2", "tok123"]) {
    assert.ok(!result.stdout.includes(secret), `output must not contain ${secret}`);
  }
});

test("cli: --config fills unset keys, the environment wins, unknown keys are rejected", () => {
  const file = configFile("PORT: 4567\nMAX_TABS: 3\nALLOW_EVALUATE: true\n");
  const fromFile = JSON.parse(cli(["--print-config", "--config", file], { API_KEY: KEY }).stdout);
  assert.equal(fromFile.port, 4567);
  assert.equal(fromFile.maxTabs, 3);
  assert.equal(fromFile.allowEvaluate, true);
  const envWins = JSON.parse(cli(["--print-config", "--config", file], { API_KEY: KEY, PORT: "5000" }).stdout);
  assert.equal(envWins.port, 5000);

  // A typo'd restriction must not silently do nothing.
  const typo = cli(["--validate-config", "--config", configFile("URL_ALLOWLISTS: example.com\n")], { API_KEY: KEY });
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /unknown key\(s\).*URL_ALLOWLISTS/);

  const missing = cli(["--validate-config", "--config", "/nonexistent/config.yaml"], { API_KEY: KEY });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /failed to load --config/);
  assert.equal(cli(["--validate-config", "--config="], { API_KEY: KEY }).code, 1);
});
