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
import { applyYamlOverlayFromString, formatYamlError, suggestOption } from "./cli";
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

test("YAML overlay: a key with surrounding whitespace is named and nothing is applied", () => {
  for (const [bad, value] of [
    [" P5_YAML_WS", "1"],
    ["P5_YAML_WS ", "1"],
    ["\tP5_YAML_WS\n", "1"],
    [" P5_YAML_WS", "null"],
  ] as const) {
    withEnv({ P5_YAML_OK: undefined, P5_YAML_WS: undefined, [bad]: undefined }, () => {
      // JSON.stringify gives a double-quoted YAML key with the whitespace intact.
      assert.throws(() => applyYamlOverlayFromString(`P5_YAML_OK: early\n${JSON.stringify(bad)}: ${value}\n`), {
        message: `config key "${bad}" has surrounding whitespace`,
      });
      assert.equal(process.env.P5_YAML_OK, undefined, "keys before the bad one must not have been applied");
      assert.equal(process.env[bad], undefined);
    });
  }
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

test("YAML overlay: a repeated key is named, no value is printed, nothing is applied", () => {
  const files = [
    "MAX_TABS: FIRSTSECRET\nMAX_TABS: SECONDSECRET\n",
    'MAX_TABS: FIRSTSECRET\n"MAX_TABS": SECONDSECRET\n',
    "{MAX_TABS: FIRSTSECRET, MAX_TABS: SECONDSECRET}\n",
    "&name MAX_TABS: FIRSTSECRET\n*name : SECONDSECRET\n",
  ];
  withEnv({ MAX_TABS: undefined }, () => {
    for (const file of files) {
      assert.throws(
        () => applyYamlOverlayFromString(file),
        (err: Error) => {
          assert.match(err.message, /^YAML parse error at line 1|^YAML parse error at line 2/);
          assert.match(err.message, /duplicated mapping key "MAX_TABS"$/);
          assert.doesNotMatch(err.message, /SECRET/);
          return true;
        },
        file
      );
      assert.equal(process.env.MAX_TABS, undefined);
    }
  });
});

test("YAML overlay: a repeated key that is not a known setting is not echoed", () => {
  // Key text can be a value: glued to the name, reached by alias, or nested.
  const files = [
    "{API_KEY:GLUEDSECRET, API_KEY:GLUEDSECRET}\n",
    "{API_KEY=GLUEDSECRET, API_KEY=GLUEDSECRET}\n",
    "? Bearer GLUEDSECRET\n? Bearer GLUEDSECRET\n",
    "{API_KEY-GLUEDSECRET, API_KEY-GLUEDSECRET}\n",
    "API_KEY: &k GLUEDSECRET\n*k : a\n*k : b\n",
    "API_KEY: {GLUEDSECRET, GLUEDSECRET}\n",
  ];
  for (const file of files) {
    assert.throws(
      () => applyYamlOverlayFromString(file),
      (err: Error) => {
        assert.match(err.message, /duplicated mapping key$/);
        assert.doesNotMatch(err.message, /GLUEDSECRET/);
        return true;
      },
      file
    );
  }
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

test("suggestOption: one edit for short names, two for longer ones, case-insensitive", () => {
  const cases: [string, string | undefined][] = [
    ["confg", "config"],
    ["cnfg", "config"], // two edits, long name
    ["cfg", undefined], // three edits
    ["sdtio", "stdio"], // adjacent swap counts as one edit
    ["hlep", "help"],
    ["hlp", "help"],
    ["hl", undefined], // two edits, short name
    ["CONFG", "config"],
    ["print-confg", "print-config"],
    ["validate-confg", "validate-config"],
    ["nope", undefined],
    ["verbose", undefined],
    ["port", undefined],
    ["__proto__", undefined],
    ["constructor", undefined],
    ["", undefined],
  ];
  for (const [name, expected] of cases) assert.equal(suggestOption(name), expected, name);
});

test("cli: a mistyped long option gets a suggestion before the usage text", () => {
  const usage = cli(["--help"]).stdout;
  const cases: [string[], string, string][] = [
    [["--confg", "x.yaml"], "--confg", "--config"],
    [["--confg=s3cr3t-value"], "--confg", "--config"],
    [["--sdtio"], "--sdtio", "--stdio"],
    [["--hlep"], "--hlep", "--help"],
    [["--print-confg"], "--print-confg", "--print-config"],
    [["--validate-confg"], "--validate-confg", "--validate-config"],
    // Only the first unknown option, the one Node reports, is considered.
    [["--stdio", "--hlep", "--sdtio"], "--hlep", "--help"],
  ];
  for (const [args, typed, suggestion] of cases) {
    const result = cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(result.stdout, "");
    const [message] = result.stderr.split("\n");
    assert.ok(message.startsWith(`Unknown option '${typed}'`), result.stderr);
    assert.equal(result.stderr, `${message}\nDid you mean ${suggestion}?\n\n${usage}`);
    assert.ok(!result.stderr.includes("s3cr3t-value"), "the =value must not be echoed");
  }
});

test("cli: parse errors without a close long option keep the plain message and usage", () => {
  const usage = cli(["--help"]).stdout;
  const cases = [
    ["--nope"],
    ["--verbose"],
    ["--port"],
    ["--nope", "--confg"],
    ["-x"],
    ["-config"],
    ["-x", "--confg"],
    ["--__proto__"],
    ["--__proto__=x"],
    ["--constructor"],
    ["--config"],
    ["--stdio=1"],
    ["confg"],
    ["confg", "--confg"],
  ];
  for (const args of cases) {
    const result = cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.endsWith(`\n\n${usage}`), result.stderr);
    assert.ok(!result.stderr.includes("Did you mean"), result.stderr);
  }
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

  const twice = cli(["--validate-config", "--config", configFile("MAX_TABS: 7391\nMAX_TABS: 8462\n")], {
    API_KEY: KEY,
  });
  assert.equal(twice.code, 1);
  assert.match(twice.stderr, /duplicated mapping key "MAX_TABS"/);
  assert.doesNotMatch(twice.stdout + twice.stderr, /7391|8462/);

  // A missing API_KEY or a bad variable must not replace the parse error.
  const badEnv = cli(["--validate-config", "--config", configFile("MAX_TABS: 1\nMAX_TABS: 2\n")], { PORT: "nope" });
  assert.equal(badEnv.code, 1);
  assert.match(badEnv.stderr, /duplicated mapping key "MAX_TABS"/);
  assert.doesNotMatch(badEnv.stderr, /fatal config error/);

  const missing = cli(["--validate-config", "--config", "/nonexistent/config.yaml"], { API_KEY: KEY });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /failed to load --config/);
  assert.equal(cli(["--validate-config", "--config="], { API_KEY: KEY }).code, 1);
});

// js-yaml quotes file text in some of its reasons, and an unquoted secret that
// starts with `*` or `!` is exactly what ends up quoted.
const leakyYaml: [yaml: string, where: string, reason: string][] = [
  ["API_KEY: *sekret\n", "line 1, column 11", "unidentified alias"],
  ["API_KEY: !sekret x\n", "line 1, column 10", "unknown scalar tag"],
  ["API_KEY: !sekret [x]\n", "line 1, column 10", "unknown sequence tag"],
  ["API_KEY: !sekret {a: b}\n", "line 1, column 10", "unknown mapping tag"],
  ["API_KEY: !sek!ret x\n", "line 1, column 18", "undeclared tag handle"],
  ["API_KEY: !sek^ret x\n", "line 1, column 18", "tag name cannot contain such characters"],
  ["API_KEY: !<sek^ret> x\n", "line 1, column 20", "tag name cannot contain such characters"],
  [
    "%TAG !sek! tag:a,1:\n%TAG !sek! tag:b,1:\n---\nA: 1\n",
    "line 3, column 1",
    "there is a previously declared suffix",
  ],
];

for (const [yaml, where, reason] of leakyYaml) {
  test(`cli: a YAML parse error prints no file text: ${yaml.trim()}`, () => {
    const file = configFile(yaml);
    const result = cli(["--validate-config", "--config", file]);
    assert.equal(result.code, 1);
    // The temp path is random, so take it out before looking for the secret.
    const stderr = result.stderr.replace(file, "<config>");
    assert.equal(stderr, `[mcp-browser] failed to load --config <config>: YAML parse error at ${where}: ${reason}\n`);
    assert.doesNotMatch(stderr, /sek|ret/);
  });
}

test("formatYamlError: an unknown reason or a plain Error is never echoed", () => {
  const unknown = { reason: 'some new reason quoting "hunter2"', mark: { line: 2, column: 4 } };
  assert.equal(formatYamlError(unknown), "YAML parse error at line 3, column 5: invalid YAML");
  assert.equal(formatYamlError({ reason: unknown.reason }), "YAML parse error: invalid YAML");
  assert.equal(formatYamlError(new Error("boom near hunter2")), "YAML parse error");
  assert.equal(formatYamlError("boom near hunter2"), "YAML parse error");
});

test("formatYamlError: common syntax errors keep their specific reason", () => {
  assert.throws(() => applyYamlOverlayFromString('A: "a\\qb"\n'), {
    message: "YAML parse error at line 1, column 7: unknown escape sequence",
  });
  assert.throws(() => applyYamlOverlayFromString("A: 1\nA: 2\n"), { message: /: duplicated mapping key$/ });
  assert.throws(() => applyYamlOverlayFromString("A: [unclosed"), {
    message: /: unexpected end of the stream within a flow collection$/,
  });
});

test("formatYamlError: reasons that insert file text keep only their fixed part", () => {
  for (const [reason, fixed] of [
    ['recursive alias "hunter2" is not supported for tag x because it uses finalize()', "recursive alias"],
    ["cannot resolve a node with !<hunter2> explicit tag", "cannot resolve a node"],
  ]) {
    assert.equal(formatYamlError({ reason }), `YAML parse error: ${fixed}`);
  }
});

test("cli: unknown config keys are listed in file order, each with its closest setting", () => {
  const file = configFile("URL_ALLOWLISTS:\nFOO_BAR: x\nMAX_TASB: 3\nOBSURA_IMAGE: y\nallowEvaluate: true\n");
  const result = cli(["--validate-config", "--config", file], { API_KEY: KEY });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr,
    `[mcp-browser] unknown key(s) in --config ${file}: ` +
      "URL_ALLOWLISTS (did you mean URL_ALLOWLIST?), FOO_BAR, MAX_TASB (did you mean MAX_TABS?), " +
      "OBSURA_IMAGE (did you mean OBSCURA_IMAGE?), allowEvaluate (did you mean ALLOW_EVALUATE?) " +
      "(keys are environment variable names, see .env.example)\n"
  );
});

test("cli: a misspelled config key is reported ahead of the config error it causes", () => {
  const value = "typo-secret-value-must-not-be-printed-0000";
  const cases: [string, Record<string, string>, string][] = [
    [`API_KYE: ${value}\n`, {}, "API_KYE (did you mean API_KEY?)"],
    ["URL_ALOWLIST: example.com\nPORT: 70000\n", { API_KEY: KEY }, "URL_ALOWLIST (did you mean URL_ALLOWLIST?)"],
    // A near miss is only named, never applied as the real setting.
    ["port: 70000\n", { API_KEY: KEY }, "port (did you mean PORT?)"],
  ];
  for (const [contents, env, listed] of cases) {
    const file = configFile(contents);
    const result = cli(["--validate-config", "--config", file], env);
    assert.equal(result.code, 1, contents);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      `[mcp-browser] unknown key(s) in --config ${file}: ${listed} ` +
        "(keys are environment variable names, see .env.example)\n"
    );
    assert.ok(!result.stderr.includes(value), "a config value must never be printed");
  }
});

test("cli: odd unknown config keys are reported bare without crashing", () => {
  for (const key of ["__proto__", "constructor", "123", ""]) {
    const file = configFile(`"${key}": x\n`);
    const result = cli(["--validate-config", "--config", file], { API_KEY: KEY });
    assert.equal(result.code, 1, key);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      `[mcp-browser] unknown key(s) in --config ${file}: ${key} (keys are environment variable names, see .env.example)\n`
    );
  }
});

test("cli: unknown-key check ignores the environment and leaves bad known values to config", () => {
  const file = configFile("PORT: 70000\n");
  const result = cli(["--validate-config", "--config", file], { API_KEY: KEY, URL_ALLOWLISTS: "x" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /PORT must be an integer between 1 and 65535/);
  assert.doesNotMatch(result.stderr, /unknown key/);
});
