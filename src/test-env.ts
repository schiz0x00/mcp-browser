// Test-only. Removes every configuration variable from the environment so a
// test starts from the documented defaults, whatever the developer's shell
// (or CI) happens to export — ALLOW_PRIVATE_IPS=true in a terminal must not
// quietly turn the SSRF tests into no-ops.
//
// The names come from .env.example, which a unit test keeps in step with
// what src/config.ts reads.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Variable names documented in .env.example (set or commented out). */
export function documentedEnvNames(): string[] {
  // .env.example sits at the repo root; this file compiles to dist/.
  const text = readFileSync(join(__dirname, "..", ".env.example"), "utf8");
  return [...text.matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
}

export function scrubConfigEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of documentedEnvNames()) delete env[name];
}
