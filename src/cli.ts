#!/usr/bin/env node
// Process entrypoint. Parses argv, applies an optional YAML config overlay,
// handles --print-config / --validate-config, then starts the HTTP server
// or the stdio transport.
//
// Config precedence:
//   1. CLI flags (--stdio) override everything.
//   2. process.env is authoritative for every config key.
//   3. --config <yaml> fills in keys not present in the environment.

import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { loadAll as yamlLoadAll } from "js-yaml";
import { redactUrl, redactUrlsInText } from "./redact";
import { VERSION } from "./version";

interface Args {
  config?: string;
  "print-config"?: boolean;
  "validate-config"?: boolean;
  stdio?: boolean;
  version?: boolean;
  help?: boolean;
}

function usage(): string {
  return `mcp-browser — MCP server driving a headless browser over CDP

Usage:
  mcp-browser [options]

Options:
  --config <path>     Load YAML config overlay (env still wins per-key)
  --print-config      Print the resolved config (API_KEY redacted) and exit
  --validate-config   Load config, exit 0 if valid, non-zero on error
  --stdio             Use stdio transport instead of HTTP (also: MCP_TRANSPORT=stdio)
  -v, --version       Print the version and exit
  -h, --help          Show this help

Env vars are documented in .env.example.`;
}

function parse(): Args {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      "print-config": { type: "boolean" },
      "validate-config": { type: "boolean" },
      stdio: { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  return values as Args;
}

// Flat map YAML → env. Nested tables are rejected — env is a flat namespace,
// and silently squashing `{tls: {enabled: true}}` into `TLS_ENABLED=true`
// would be guesswork.
export function applyYamlOverlay(path: string): string[] {
  const raw = readFileSync(path, "utf8");
  return applyYamlOverlayFromString(raw);
}

/** Format a YAML parse failure WITHOUT its snippet: js-yaml's error
 * message embeds lines around the error position, which in a config
 * file can include an API_KEY or credentialed CDP_URL line — and this
 * message goes to stderr (container/CI logs). Reason + line/column
 * only, URLs redacted like every other startup error. */
export function formatYamlError(err: unknown): string {
  const e = err as { reason?: unknown; mark?: { line?: unknown; column?: unknown } };
  if (typeof e?.reason === "string") {
    const where =
      typeof e.mark?.line === "number" && typeof e.mark?.column === "number"
        ? ` at line ${e.mark.line + 1}, column ${e.mark.column + 1}`
        : "";
    return redactUrlsInText(`YAML parse error${where}: ${e.reason}`);
  }
  return redactUrlsInText(err instanceof Error ? (err.message.split("\n")[0] ?? "") : String(err));
}

/** Applies the overlay to process.env; returns every key the file set or
 * tried to set, so the caller can reject ones nothing reads. Exported
 * for tests. */
export function applyYamlOverlayFromString(raw: string): string[] {
  // loadAll, because load() throws on a file with no document at all
  // (empty, or only comments), which is a perfectly good "no overrides".
  let docs: unknown[];
  try {
    docs = yamlLoadAll(raw);
  } catch (err) {
    throw new Error(formatYamlError(err), { cause: err });
  }
  if (docs.length > 1) throw new Error("config file must contain a single YAML document");
  const doc = docs[0];
  if (doc === null || doc === undefined) return [];
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`config file must be a top-level YAML map, got ${Array.isArray(doc) ? "array" : typeof doc}`);
  }
  const entries = Object.entries(doc as Record<string, unknown>);
  // Validate the whole file before applying any of it.
  for (const [key, value] of entries) {
    if (value !== null && typeof value === "object") {
      throw new Error(`config key "${key}" must be a scalar (string/number/boolean); nested tables are not supported`);
    }
  }
  for (const [key, value] of entries) {
    if (value === null || value === undefined) continue;
    if (process.env[key] !== undefined && process.env[key] !== "") continue; // env wins
    process.env[key] = String(value);
  }
  return entries.map(([key]) => key);
}

function main(): void {
  let args: Args;
  try {
    args = parse();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${usage()}\n`);
    process.exit(2);
  }

  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    process.exit(0);
  }

  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }

  let overlayKeys: string[] = [];
  if (args.config !== undefined) {
    try {
      if (args.config === "") throw new Error("no path given");
      overlayKeys = applyYamlOverlay(args.config);
    } catch (err) {
      process.stderr.write(`[mcp-browser] failed to load --config ${args.config}: ${(err as Error).message}\n`);
      process.exit(1);
    }
  }

  // Must be in the environment before config.ts is first loaded: it selects
  // the transport (no API key in stdio mode) and logger.ts routes logs to
  // stderr for it (stdout is reserved for JSON-RPC).
  if (args.stdio) process.env.MCP_TRANSPORT = "stdio";

  // Importing config triggers its eager env parse (fail-fast on bad values).
  // Order matters: any YAML overlay above must have populated env already.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { config, isKnownEnvName } = require("./config") as typeof import("./config");

  // A key nothing reads is almost always a typo, and a typo'd restriction
  // (URL_ALLOWLISTS, allow_evaluate) must not silently do nothing.
  const unknown = overlayKeys.filter((key) => !isKnownEnvName(key));
  if (unknown.length > 0) {
    process.stderr.write(
      `[mcp-browser] unknown key(s) in --config ${args.config}: ${unknown.join(", ")} ` +
        `(keys are environment variable names, see .env.example)\n`
    );
    process.exit(1);
  }

  if (args["print-config"]) {
    const redacted = { ...config, apiKey: config.apiKey ? "[REDACTED]" : "", cdpUrl: redactUrl(config.cdpUrl) };
    process.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
    process.exit(0);
  }

  if (args["validate-config"]) {
    process.stdout.write("config ok\n");
    process.exit(0);
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const server = require("./server") as typeof import("./server");
  if (config.transport === "stdio") {
    server.bootStdio().catch((err) => {
      process.stderr.write(`[mcp-browser] stdio boot failed: ${(err as Error).message}\n`);
      process.exit(1);
    });
    return;
  }
  server.boot();
}

if (require.main === module) {
  main();
}
