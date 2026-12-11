import { readFileSync } from "node:fs";
import { join } from "node:path";

// package.json sits one level above both src/ and dist/, in the repo, the
// npm tarball and the container image alike. A layout that loses it (a
// dist/ copied alone) fails loudly at startup instead of silently
// reporting version 0.0.0 to every client.
function readVersion(): string {
  const path = join(__dirname, "..", "package.json");
  let pkg: { version?: unknown };
  try {
    pkg = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
  } catch (err) {
    throw new Error(`Cannot read package.json at ${path} — the server cannot report its version`, { cause: err });
  }
  if (typeof pkg.version !== "string" || pkg.version === "") {
    throw new Error(`package.json at ${path} has no version field — the server cannot report its version`);
  }
  return pkg.version;
}

export const VERSION = readVersion();
