#!/usr/bin/env node
// Process entrypoint. Parses argv, applies an optional YAML config overlay,
// handles --print-config / --validate-config, then starts the HTTP server
// or the stdio transport.
//
// Config precedence:
//   1. CLI flags (--stdio) override everything.
//   2. process.env is authoritative for every config key.
//   3. --config <yaml> fills in keys not present in the environment.

import { parseArgs, type ParseArgsConfig } from "node:util";
import { readFileSync } from "node:fs";
import { CORE_SCHEMA, loadAll as yamlLoadAll, mapTag } from "js-yaml";
import { isKnownEnvName, suggestEnvName } from "./env-names";
import { redactUrl } from "./redact";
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

const OPTIONS = {
  config: { type: "string" },
  "print-config": { type: "boolean" },
  "validate-config": { type: "boolean" },
  stdio: { type: "boolean" },
  version: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
} satisfies ParseArgsConfig["options"];

function parse(): Args {
  const { values } = parseArgs({ options: OPTIONS, strict: true });
  return values as Args;
}

/** Edit distance where insert, delete, substitute and adjacent swap each
 * cost 1 (optimal string alignment). */
function editDistance(a: string, b: string): number {
  const d = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    d.push([i]);
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** The long option a mistyped name (without "--") was probably meant to be.
 * Short option names tolerate one edit, longer ones two; ties go to
 * declaration order. Exported for tests. */
export function suggestOption(name: string): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const option of Object.keys(OPTIONS)) {
    const distance = editDistance(name.toLowerCase(), option);
    if (distance <= (option.length <= 5 ? 1 : 2) && distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }
  return best;
}

/** Extra line for an unknown-option error, or "" when there is nothing to
 * suggest. Never includes what the user typed after "=". */
function suggestionLine(err: unknown): string {
  if ((err as NodeJS.ErrnoException).code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") return "";
  // Lenient re-parse: the first unknown token is the one the error reports.
  const { tokens } = parseArgs({ options: OPTIONS, strict: false, tokens: true });
  for (const token of tokens) {
    if (token.kind !== "option" || Object.hasOwn(OPTIONS, token.name)) continue;
    const suggestion = token.rawName.startsWith("--") ? suggestOption(token.name) : undefined;
    return suggestion === undefined ? "" : `\nDid you mean --${suggestion}?`;
  }
  return "";
}

// Flat map YAML → env. Nested tables are rejected — env is a flat namespace,
// and silently squashing `{tls: {enabled: true}}` into `TLS_ENABLED=true`
// would be guesswork.
export function applyYamlOverlay(path: string): string[] {
  const raw = readFileSync(path, "utf8");
  return applyYamlOverlayFromString(raw);
}

// The fixed part of each js-yaml parse reason, up to where it inserts file text.
const SAFE_YAML_REASONS = [
  // Indentation, tabs and layout.
  "bad indentation of a mapping entry",
  "bad indentation of a sequence entry",
  "deficient indentation",
  "tab characters must not be used in indentation",
  "a line break is expected",
  "a whitespace character is expected after the key-value separator within a block mapping",
  "end of the stream or a document separator is expected",
  "directives end mark is expected",
  "can not read a document",
  // Mappings and flow collections.
  "duplicated mapping key",
  "expected ':' after a mapping key",
  "can not read a block mapping entry; a multiline key may not be an implicit key",
  "missed comma between flow collection entries",
  "expected the node content, but found ','",
  "unexpected end of the stream within a flow collection",
  "incomplete mapping pair in event stream",
  // Quoted and block scalars.
  "unexpected end of the stream within a single quoted scalar",
  "unexpected end of the stream within a double quoted scalar",
  "unexpected end of the document within a single quoted scalar",
  "unexpected end of the document within a double quoted scalar",
  "unknown escape sequence",
  "expected hexadecimal character",
  "expected valid JSON character",
  "the stream contains non-printable characters",
  "repeat of a chomping mode identifier",
  "repeat of an indentation width identifier",
  "bad explicit indentation width of a block scalar; it cannot be less than one",
  // Anchors and aliases.
  "unidentified alias",
  "recursive alias",
  "duplication of an anchor property",
  "name of an anchor node must contain at least one character",
  "name of an alias node must contain at least one character",
  "alias node should not have any properties",
  // Tags and directives.
  "unknown scalar tag",
  "unknown sequence tag",
  "unknown mapping tag",
  "undeclared tag handle",
  "tag name cannot contain such characters",
  "named tag handle cannot contain such characters",
  "tag suffix cannot contain exclamation marks",
  "tag suffix cannot contain flow indicator characters",
  "unexpected end of the stream within a verbatim tag",
  "duplication of a tag property",
  "there is a previously declared suffix",
  "directive name must not be less than one character in length",
  "duplication of %YAML directive",
  "YAML directive accepts exactly one argument",
  "ill-formed argument of the YAML directive",
  "unacceptable YAML version of the document",
  "TAG directive accepts exactly two arguments",
  "ill-formed tag handle (first argument) of the TAG directive",
  "ill-formed tag prefix (second argument) of the TAG directive",
  // Typed values, merges and limits.
  "cannot resolve a node",
  "cannot resolve a pairs item",
  "cannot resolve a set item",
  "cannot resolve an ordered map item",
  "duplicate key in ordered map",
  "object-based map does not support complex keys",
  "cannot merge mappings; the provided source object is unacceptable",
  "abnormal merge sequence size",
  "merge keys exceeded maxTotalMergeKeys",
  "aliases exceeded maxAliases",
  "nesting exceeded maxDepth",
];

/** Format a YAML parse failure using only text from this file, plus
 * line/column. js-yaml's message embeds lines around the error, and many
 * of its reasons quote aliases or tags — either can be an API_KEY, and this
 * message goes to stderr (container/CI logs). So a reason only selects a
 * phrase from SAFE_YAML_REASONS; an unrecognised one is never printed.
 * A repeated key is named only if it is a known setting: any other key
 * text may be a value (`{API_KEY:secret}`, an alias, a nested collection). */
export function formatYamlError(err: unknown, repeatedKey?: string): string {
  const e = err as { reason?: unknown; mark?: { line?: unknown; column?: unknown } };
  const reason = e?.reason;
  if (typeof reason !== "string") return "YAML parse error";
  const where =
    typeof e.mark?.line === "number" && typeof e.mark?.column === "number"
      ? ` at line ${e.mark.line + 1}, column ${e.mark.column + 1}`
      : "";
  const safe = SAFE_YAML_REASONS.find((phrase) => reason.startsWith(phrase));
  const name = repeatedKey !== undefined && isKnownEnvName(repeatedKey) ? ` "${repeatedKey}"` : "";
  return `YAML parse error${where}: ${safe ?? "invalid YAML"}${name}`;
}

/** Applies the overlay to process.env; returns every key the file set or
 * tried to set, so the caller can reject ones nothing reads. Exported
 * for tests. */
export function applyYamlOverlayFromString(raw: string): string[] {
  // loadAll, because load() throws on a file with no document at all
  // (empty, or only comments), which is a perfectly good "no overrides".
  let docs: unknown[];
  // js-yaml's "duplicated mapping key" error does not say which key, so
  // note it as the parser's duplicate check finds it.
  let repeatedKey: string | undefined;
  const schema = CORE_SCHEMA.withTags({
    ...mapTag,
    has: (map, key) => {
      const found = mapTag.has(map, key);
      if (found) repeatedKey = String(key);
      return found;
    },
  });
  try {
    docs = yamlLoadAll(raw, { schema });
  } catch (err) {
    throw new Error(formatYamlError(err, repeatedKey), { cause: err });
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
    if (key !== key.trim()) throw new Error(`config key "${key}" has surrounding whitespace`);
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
    process.stderr.write(`${(err as Error).message}${suggestionLine(err)}\n\n${usage()}\n`);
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

  // A key nothing reads is almost always a typo, and a typo'd restriction
  // (URL_ALLOWLISTS, allow_evaluate) must not silently do nothing. Checked
  // before config.ts loads: the typo may be why loading would fail (API_KYE).
  const unknown = overlayKeys.filter((key) => !isKnownEnvName(key));
  if (unknown.length > 0) {
    const listed = unknown.map((key) => {
      const suggestion = suggestEnvName(key);
      return suggestion === undefined ? key : `${key} (did you mean ${suggestion}?)`;
    });
    process.stderr.write(
      `[mcp-browser] unknown key(s) in --config ${args.config}: ${listed.join(", ")} ` +
        `(keys are environment variable names, see .env.example)\n`
    );
    process.exit(1);
  }

  // Must be in the environment before config.ts is first loaded: it selects
  // the transport (no API key in stdio mode) and logger.ts routes logs to
  // stderr for it (stdout is reserved for JSON-RPC).
  if (args.stdio) process.env.MCP_TRANSPORT = "stdio";

  // Importing config triggers its eager env parse (fail-fast on bad values).
  // Order matters: any YAML overlay above must have populated env already.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { config } = require("./config") as typeof import("./config");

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
