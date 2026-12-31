// Log redaction: strip credentials from URLs and known-sensitive header
// keys before anything is logged or printed. No dependencies, so config and
// CLI code can use it without loading the browser layer.

const REDACT_KEYS = new Set(["authorization", "cookie", "set-cookie", "x-api-key", "proxy-authorization"]);
// Parameter names that carry a credential: anything containing one of the
// telltale words (access_token, client_secret, X-Amz-Signature, ...) and a
// few exact short names that would match too much as substrings.
const REDACT_QUERY_PARAM = /token|secret|passw|auth|signature|credential|jwt|session|api[-_]?key|^(key|code|sig|pwd)$/i;

/** True when a query-parameter NAME looks like it carries a credential —
 * the same pattern `redactUrl` blanks values for, exported so other tools
 * (discover_api's samples) apply exactly one definition of "credential". */
export function isCredentialParamName(name: string): boolean {
  return REDACT_QUERY_PARAM.test(name);
}

/** Scrub credential assignments nested inside a piece of text — a benign
 * parameter whose VALUE is itself a URL or fragment carrying credentials
 * (`next=/reset?code=SECRET`, a percent-encoded `?access_token=…` inside a
 * redirect target). Absolute URLs inside go through `redactUrlsInText`;
 * the assignment pass then covers relative fragments. `?` is excluded
 * from both the name and value charsets so a nested `?code=…` after a
 * benign assignment is matched as its own assignment rather than being
 * swallowed into the preceding value. Percent-encoded separators are
 * decoded (depth-capped) so nested encoded assignments are found too;
 * callers that re-encode (URL serialization) preserve the decoded
 * semantics, display callers show the decoded form. Exported so
 * discover_api samples and log/error scrubbing apply one definition. */
export function scrubCredentialAssignments(text: string, depth = 0): string {
  if (depth > 4 || text === "") return text;
  // Decode repeatedly (bounded): one pass turns a double-encoded target
  // (`%253Fcode%253D…`, which is what searchParams hands us for a
  // triple-encoded URL) into a single-encoded one whose separators are
  // still escapes, and a single decode left those assignments invisible.
  // `%25` stays in the trigger set while such layers remain; a malformed
  // escape stops the loop and the text is scrubbed as-is.
  let decoded = text;
  for (let pass = 0; pass < 4; pass++) {
    if (!/%3f|%26|%3d|%3b|%23|%25/i.test(decoded)) break;
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return assignmentPass(redactUrlsInText(decoded), depth);
}

/** The assignment pass over text whose URLs were already scrubbed by the
 * caller's redactUrlsInText pass: credential names are blanked, benign
 * values recurse via scrubParamValue. */
function assignmentPass(text: string, depth: number): string {
  // Separators include whitespace/quotes/brackets, not only ?&#;: a bare
  // fragment inside error prose ("bad pattern next=token=…") has a space
  // before the name, and `^`-only-at-string-start missed it entirely.
  return text.replace(
    /(^|[?&#;\s"'`<([])([^=\s?&#;]+)=([^&#;\s?]*)/g,
    (_match, sep: string, name: string, value: string) =>
      isCredentialParamName(name) ? `${sep}${name}=[REDACTED]` : `${sep}${name}=${scrubParamValue(value, depth + 1)}`
  );
}

/** Scrub one benign assignment's value. A value carrying a URL was
 * already scrubbed by the enclosing redactUrlsInText pass (which recurses
 * through redactUrl), so only the assignment pass re-runs on it —
 * re-entering the URL pass per nesting level made a chain of nested
 * redirect targets (`?next=<long URL>` × 25) exponential, while the
 * assignment pass alone still catches the `=`-chains inside it. Values
 * without a URL get the full decode + URL + assignment treatment. */
function scrubParamValue(value: string, depth: number): string {
  if (depth > 4) return value;
  return value.includes("://") ? assignmentPass(value, depth) : scrubCredentialAssignments(value, depth);
}

/** Redact credentials (userinfo, sensitive query params, and a fragment
 * that carries parameters, as OAuth implicit-flow callbacks do) from a URL. */
export function redactUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // Not parseable as a URL, but it may still look like one: drop anything
    // that could be userinfo or a query string rather than echo it.
    return rawUrl.replace(/\/\/[^/@\s]*@(?:[^/?#\s]*@)?/, "//REDACTED@").replace(/[?#].*$/s, "?[REDACTED]");
  }
  // A bare username is often a token (https://<token>@host), so the whole
  // userinfo goes, not just the password.
  if (url.username || url.password) {
    url.username = "REDACTED";
    url.password = "";
  }
  // One set() per DISTINCT credential name: set() already rewrites every
  // occurrence, and calling it per occurrence rescans/rebuilds the whole
  // parameter list each time — O(P²) on a long URL with many repeats.
  const seenKeys = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (REDACT_QUERY_PARAM.test(key)) url.searchParams.set(key, "[REDACTED]");
  }
  // A benign parameter's VALUE can itself carry nested credential
  // assignments (`next=/reset?code=…`): scrub those too, rebuilding the
  // parameter list (duplicates preserved, credential values already
  // blanked above) only when a benign value actually changes. The mapped
  // list is computed ONCE: probing with some() and recomputing with map()
  // scrubbed every nested target twice per level, which is exponential
  // on a chain of nested redirect targets.
  const entries = [...url.searchParams.entries()];
  let changed = false;
  const mapped = entries.map(([key, value]): [string, string] => {
    if (REDACT_QUERY_PARAM.test(key)) return [key, "[REDACTED]"];
    const scrubbed = scrubCredentialAssignments(value);
    if (scrubbed !== value) changed = true;
    return [key, scrubbed];
  });
  if (changed) url.search = new URLSearchParams(mapped).toString();
  // A plain anchor (#section) stays; a fragment with key=value pairs goes.
  if (url.hash.includes("=")) url.hash = "[REDACTED]";
  return url.toString();
}

// Finds http(s)/ws(s) URLs embedded in free text (e.g. an Error message
// like "Navigation blocked: ... (at https://evil.com/?token=abc)") and
// redacts each one. The match runs to whitespace or a double quote, so a
// `)` or `'` INSIDE the URL (Wikipedia's `Foo_(bar)`, a query value with an
// apostrophe) stays part of the candidate; redactUrlsInText then trims only
// trailing delimiters the surrounding text added — an unmatched `)` from
// "(at <url>)", a wrapping quote, sentence punctuation — and puts them back
// after the redacted URL.
const URL_IN_TEXT = /(?:https?|wss?):\/\/[^\s"]+/gi;

/** Redact every URL found inside a piece of text. Bracket balance is
 * counted ONCE per candidate and decremented as the suffix is trimmed
 * (by index pointer, no repeated slicing): a URL ending in tens of
 * thousands of closers — a hostile page can put one in a goto error —
 * stays linear instead of quadratic. */
export function redactUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    let opens = 0;
    let closes = 0;
    let squares = 0;
    let squareCloses = 0;
    let braces = 0;
    let braceCloses = 0;
    for (let i = 0; i < match.length; i++) {
      const ch = match[i];
      if (ch === "(") opens++;
      else if (ch === ")") closes++;
      else if (ch === "[") squares++;
      else if (ch === "]") squareCloses++;
      else if (ch === "{") braces++;
      else if (ch === "}") braceCloses++;
    }
    let end = match.length;
    while (end > 0) {
      const last = match[end - 1];
      let trim = false;
      if (last === ")") {
        if (closes > opens) {
          closes--;
          trim = true;
        }
      } else if (last === "]") {
        if (squareCloses > squares) {
          squareCloses--;
          trim = true;
        }
      } else if (last === "}") {
        if (braceCloses > braces) {
          braceCloses--;
          trim = true;
        }
      } else if (last === "'" || last === ">" || ".,;:!?".includes(last)) {
        trim = true;
      }
      if (!trim) break;
      end--;
    }
    return redactUrl(match.slice(0, end)) + match.slice(end);
  });
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  if (typeof x !== "object" || x === null) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

/** Deep-redact a value for logging: known-sensitive keys (case-insensitive)
 * are replaced, and URLs inside strings and Error messages lose their
 * credentials. Recurses into plain objects and arrays only; other class
 * instances (Buffer, Date, ...) pass through untouched. Cyclic or
 * excessively deep values yield a placeholder instead of recursing until
 * the stack gives out — a logging path must never crash on odd input. */
export function redact(value: unknown): unknown {
  return redactInner(value, new Set(), new WeakMap(), 0);
}

const REDACT_MAX_DEPTH = 100;

function redactInner(value: unknown, ancestors: Set<object>, memo: WeakMap<object, unknown>, depth: number): unknown {
  if (typeof value === "string") return redactUrlsInText(value);
  if (value instanceof Error) {
    try {
      return {
        name: value.name,
        message: redactUrlsInText(value.message),
        stack: value.stack ? redactUrlsInText(value.stack) : undefined,
      };
    } catch {
      return { name: "Error", message: "[Unreadable]", stack: undefined };
    }
  }
  // Memoized per redact() call: a shared (non-cyclic) sub-object is
  // processed once and reused, so a DAG-shaped input cannot double the
  // work per level. Ancestors still win over the memo for true cycles.
  if (Array.isArray(value)) {
    if (ancestors.has(value) || depth > REDACT_MAX_DEPTH) return "[Circular]";
    const memoHit = memo.get(value);
    if (memoHit !== undefined) return memoHit;
    ancestors.add(value);
    try {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        // An index getter can throw on odd input: that entry degrades to
        // a placeholder instead of crashing the logging path.
        let item: unknown;
        try {
          item = value[i];
        } catch {
          out.push("[Unreadable]");
          continue;
        }
        out.push(redactInner(item, ancestors, memo, depth + 1));
      }
      memo.set(value, out);
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value) || depth > REDACT_MAX_DEPTH) return "[Circular]";
    const memoHit = memo.get(value);
    if (memoHit !== undefined) return memoHit;
    ancestors.add(value);
    try {
      const out: Record<string, unknown> = {};
      // Keys first, values read one at a time under try/catch: Object.entries
      // would evaluate every getter up front, so one throwing getter would
      // sink the whole object instead of degrading to a placeholder.
      for (const k of Object.keys(value)) {
        let v: unknown;
        try {
          v = value[k];
        } catch {
          Object.defineProperty(out, k, {
            value: "[Unreadable]",
            enumerable: true,
            configurable: true,
            writable: true,
          });
          continue;
        }
        // defineProperty, not assignment: `out["__proto__"] = x` would hit
        // the inherited setter and drop (or re-prototype) the key.
        Object.defineProperty(out, k, {
          value: REDACT_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : redactInner(v, ancestors, memo, depth + 1),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      memo.set(value, out);
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  return value;
}
