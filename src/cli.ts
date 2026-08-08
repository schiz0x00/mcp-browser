#!/usr/bin/env node
// Process entrypoint. Parses argv, applies an optional YAML config overlay
// (file → env → flags — env stays authoritative, file only fills gaps),
// handles --print-config / --validate-config short-circuits, then boots
// the HTTP server via `require('./server').boot()`.
//
// Config precedence contract (documented in README/docs/architecture):
//   1. CLI flags override everything (currently only --stdio / --config).
//   2. process.env is authoritative for every named config key.
//   3. --config <yaml> fills in defaults for keys not present in env.

import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { load as yamlLoad } from "js-yaml";

interface Args {
  config?: string;
  "print-config"?: boolean;
  "validate-config"?: boolean;
  stdio?: boolean;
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
  --help              Show this help

Env vars are documented in .env.example.`;
}

function parse(): Args {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      "print-config": { type: "boolean" },
      "validate-config": { type: "boolean" },
      stdio: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  return values as Args;
}

// Flat map YAML → env. Nested tables are rejected — env is a flat namespace,
// and silently squashing `{tls: {enabled: true}}` into `TLS_ENABLED=true` is
// the kind of magic that costs an on-call engineer 40 minutes. Exported for
// tests.
export function applyYamlOverlay(path: string): void {
  const raw = readFileSync(path, "utf8");
  applyYamlOverlayFromString(raw);
}

export function applyYamlOverlayFromString(raw: string): void {
  const doc = yamlLoad(raw);
  if (doc === null || doc === undefined) return; // empty file: no-op
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`config file must be a top-level YAML map, got ${Array.isArray(doc) ? "array" : typeof doc}`);
  }
  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "object") {
      throw new Error(`config key "${key}" must be a scalar (string/number/boolean); nested tables are not supported`);
    }
    if (process.env[key] !== undefined && process.env[key] !== "") continue; // env wins
    process.env[key] = String(value);
  }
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

  if (args.config) {
    try {
      applyYamlOverlay(args.config);
    } catch (err) {
      process.stderr.write(`[mcp-browser] failed to load --config ${args.config}: ${(err as Error).message}\n`);
      process.exit(1);
    }
  }

  // stdio mode short-circuits: flip the transport marker so logger.ts routes
  // to stderr (stdout is reserved for JSON-RPC), and inject a dummy API_KEY
  // so config.ts's eager loadApiKey() doesn't fatal — auth only fires on the
  // HTTP layer, which never boots when we go stdio.
  const stdioMode = args.stdio || process.env.MCP_TRANSPORT === "stdio";
  if (stdioMode) {
    process.env.MCP_TRANSPORT = "stdio";
    if (!process.env.API_KEY) {
      process.env.API_KEY = "stdio-transport-no-auth-needed-placeholder-key-0000";
    }
  }

  // Importing config triggers its eager env parse (fail-fast on bad values).
  // Order matters: any YAML overlay above must have populated env already.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { config } = require("./config") as typeof import("./config");

  if (args["print-config"]) {
    const redacted = { ...config, apiKey: "[REDACTED]" };
    process.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
    process.exit(0);
  }

  if (args["validate-config"]) {
    process.stdout.write("config ok\n");
    process.exit(0);
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const server = require("./server") as typeof import("./server");
  if (stdioMode) {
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
