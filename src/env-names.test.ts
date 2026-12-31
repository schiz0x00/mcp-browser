// Setting-name matching, and that the name list stays in step with config.ts.

// The environment is set up before config is imported: tsc preserves this
// order in the commonjs emit, so this runs ahead of the require() calls below.
import { scrubConfigEnv } from "./test-env";
scrubConfigEnv();
process.env["API_KEY"] = "env-names-test-dummy-key-do-not-use-in-prod";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { configEnvNames } from "./config";
import { ENV_NAMES, isKnownEnvName, suggestEnvName } from "./env-names";

test("ENV_NAMES is exactly what config.ts reads", () => {
  assert.deepEqual([...ENV_NAMES].sort(), configEnvNames());
});

test("env-names loads without loading config (no API key needed, nothing printed)", () => {
  const script = join(__dirname, "env-names.js");
  const result = spawnSync(process.execPath, [script], { env: {}, encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("suggestEnvName: close misspellings, including external names", () => {
  const cases: [string, string][] = [
    ["URL_ALLOWLISTS", "URL_ALLOWLIST"],
    ["MAX_TASB", "MAX_TABS"], // adjacent swap
    ["API_KYE", "API_KEY"],
    ["OBSURA_IMAGE", "OBSCURA_IMAGE"],
    ["OTEL_EXPORTER_OTLP_ENDPOIN", "OTEL_EXPORTER_OTLP_ENDPOINT"],
  ];
  for (const [typed, expected] of cases) assert.equal(suggestEnvName(typed), expected, typed);
});

test("suggestEnvName: case, underscores, hyphens and whitespace don't matter", () => {
  for (const typed of ["allow_evaluate", "allow-evaluate", "allowEvaluate", "Allow Evaluate"]) {
    assert.equal(suggestEnvName(typed), "ALLOW_EVALUATE", typed);
  }
  assert.equal(suggestEnvName("port"), "PORT");
  assert.equal(isKnownEnvName("port"), false, "a near miss is still unknown");
});

test("suggestEnvName: one edit for short names, two for longer ones", () => {
  assert.equal(suggestEnvName("PRT"), "PORT");
  assert.equal(suggestEnvName("PR"), undefined);
  assert.equal(suggestEnvName("DOMIAN"), "DOMAIN");
  assert.equal(suggestEnvName("MAX_TABSXY"), "MAX_TABS");
  assert.equal(suggestEnvName("MAX_TABSXYZ"), undefined);
});

test("suggestEnvName: the smallest distance wins, ties go to the earlier name", () => {
  // MCP_B_PORT is listed after MCP_A_PORT but is the closer of the two.
  assert.equal(suggestEnvName("MCP_B_PRT"), "MCP_B_PORT");
  // One edit from both MCP_A_PORT and MCP_B_PORT.
  assert.equal(suggestEnvName("MCP_C_PORT"), "MCP_A_PORT");
});

test("suggestEnvName: nothing for unrelated or odd keys", () => {
  for (const typed of ["FOO_BAR", "__proto__", "constructor", "toString", "123", ""]) {
    assert.equal(suggestEnvName(typed), undefined, typed);
    assert.equal(isKnownEnvName(typed), false, typed);
  }
});
