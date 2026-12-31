// Reusable E2E harness: launches a real Chromium (via the `playwright`
// devDependency — the runtime's `playwright-core` ships no browser), starts
// a local fixture site, then boots the actual mcp-browser HTTP app
// in-process pointed at that Chromium's CDP port. Tests drive the app as a
// real MCP client — see mcp-client.ts.
//
// Env (API_KEY, CDP_URL, ...) must be set before the first import of
// "../server": config.ts is a frozen singleton parsed once at import time.
// That's why "../server" is imported dynamically from inside startHarness()
// rather than at the top of this module. node:test runs each test file in
// its own process, so every file gets its own config.
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import type { IncomingMessage, Server } from "node:http";
import express, { type Express } from "express";
import { chromium } from "playwright";
import { scrubConfigEnv } from "../test-env";

/** Marker asserted on by the get_html case. */
export const FIXTURE_MARKER = "MCP_BROWSER_E2E_FIXTURE_MARKER";
/** Emitted via console.log on fixture page load. */
export const FIXTURE_CONSOLE_MARKER = "MCP_BROWSER_E2E_CONSOLE_MARKER";
/** Distinctive paragraph text for the extract_text case. */
export const FIXTURE_BODY_TEXT = "This paragraph exists for the extract_text E2E case.";
/** Value of an HttpOnly cookie set by /set-cookie; must never reach the
 * traffic log unless ALLOW_COOKIES is on. */
export const FIXTURE_COOKIE_SECRET = "MCP_BROWSER_E2E_COOKIE_SECRET";
/** Body of the file served by /file. */
export const FIXTURE_DOWNLOAD_BODY = "mcp-browser e2e download body\n";
/** JSON body served by /api/item and fetched by /api-data. */
export const FIXTURE_API_BODY = { id: 7, name: "fixture-item", ok: true };
/** Binary body served by /binary and fetched by /api-data. */
export const FIXTURE_BINARY_BYTES = [0, 1, 2, 3, 254, 255, 10, 20];
/** Cookie values set by the audit fixtures; must never appear in an
 * audit_page result (names and attributes only). */
export const FIXTURE_WEAK_COOKIE_SECRET = "weak-cookie-secret-value";
export const FIXTURE_HARDENED_COOKIE_SECRET = "hardened-cookie-secret-value";

/** Read a fixture request body to a string (the fixture app has no body
 * parser middleware). */
async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readRequestBody(req));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

function buildFixtureApp(): { app: Express; requestCounts: Map<string, number> } {
  const fixture = express();
  // Per-path hit counts, so a test can prove a URL was (or was not) fetched.
  const requestCounts = new Map<string, number>();
  fixture.use((req, _res, next) => {
    requestCounts.set(req.path, (requestCounts.get(req.path) ?? 0) + 1);
    next();
  });
  fixture.get("/style.css", (_req, res) => {
    res.type("text/css").send("body { color: navy; }");
  });
  fixture.get("/", (_req, res) => {
    res.type("html").send(
      `<!doctype html><html><head><title>mcp-browser e2e fixture</title>` +
        `<link rel="stylesheet" href="/style.css"></head>` +
        `<body>` +
        `<h1 id="marker">${FIXTURE_MARKER}</h1>` +
        `<p>${FIXTURE_BODY_TEXT}</p>` +
        `<form>` +
        `<label for="username">Username</label>` +
        `<input id="username" name="username" type="text" />` +
        // type="button" (not "submit"): a real submit inside a form with no
        // action navigates the page away on click, which would invalidate
        // every ref the test just resolved.
        `<button type="button" id="submit-btn">Submit</button>` +
        `</form>` +
        `<script>console.log(${JSON.stringify(FIXTURE_CONSOLE_MARKER)});</script>` +
        `</body></html>`
    );
  });

  // Two identically-named buttons plus one inside an iframe: refs must
  // resolve to the exact element, not "the first button called Go".
  fixture.get("/frames", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "frames",
          `<button onclick="document.title='first-clicked'">Go</button>` +
            `<button onclick="document.title='second-clicked'">Go</button>` +
            `<iframe src="/inner" title="inner frame"></iframe>`
        )
      );
  });
  fixture.get("/inner", (_req, res) => {
    res.type("html").send(page("inner", `<button onclick="parent.document.title='inner-clicked'">Inner</button>`));
  });

  // The iframe swaps its document when ARMED: a snapshot taken before the
  // swap holds refs into the OLD iframe document, which any frame
  // navigation must invalidate. Arming is a plain HTTP fetch the test
  // makes directly (the page polls for it), so no mutating tool call —
  // which would itself invalidate the refs — is needed to trigger the
  // swap, and there is no parse-time timer for a slow snapshot to race.
  const armed = { framesSwap: false, waitStates: false };
  fixture.get("/__arm-frames-swap", (_req, res) => {
    armed.framesSwap = true;
    res.type("text").send("armed");
  });
  fixture.get("/__poll-frames-swap", (_req, res) => {
    res.type("text").send(armed.framesSwap ? "1" : "0");
  });
  fixture.get("/__arm-wait-states", (_req, res) => {
    armed.waitStates = true;
    res.type("text").send("armed");
  });
  fixture.get("/__poll-wait-states", (_req, res) => {
    res.type("text").send(armed.waitStates ? "1" : "0");
  });
  fixture.get("/frames-swap", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "frames swap",
          `<iframe src="/inner" title="inner frame"></iframe>` +
            `<script>(function () { var done = false; setInterval(function () { if (done) return; ` +
            `fetch("/__poll-frames-swap", { cache: "no-store" }).then(function (r) { return r.text(); }).then(function (t) {` +
            ` if (!done && t === "1") { done = true; document.querySelector("iframe").src = "/article"; } }).catch(function () {}); }, 100); })();</script>`
        )
      );
  });

  fixture.get("/article", (_req, res) => {
    res
      .type("html")
      .send(
        `<!doctype html><html><head><title>article</title><style>.STYLE_MARKER{color:red}</style></head><body>` +
          `<script>var SCRIPT_MARKER = 1;</script>` +
          `<h1>Article heading</h1><p>Some <a href="/target">linked</a> text.</p>` +
          `<noscript>NOSCRIPT_MARKER</noscript></body></html>`
      );
  });

  // Pages whose whole text is JSON-parseable ("123") or empty: run_steps
  // must keep both as the exact strings those tools returned.
  fixture.get("/number-text", (_req, res) => {
    res.type("html").send(page("number", `<p>123</p>`));
  });

  // A page that blocks leaving (beforeunload) and a prompt whose default
  // is longer than the dialog log's truncation cap.
  fixture.get("/beforeunload", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "beforeunload",
          `<p>stay?</p><a id="leave" href="/dialogs">leave</a>` +
            `<script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = ""; });</script>`
        )
      );
  });
  fixture.get("/long-prompt", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "long prompt",
          `<button id="long-btn" onclick="document.getElementById('out').textContent='len:'+(prompt('Name?', 'y'.repeat(9000))||'').length">Prompt</button>` +
            `<div id="out"></div>`
        )
      );
  });

  // An endless event stream, and a chunked response whose body finishes
  // late — what get_response_body / wait_for_response completion look like.
  fixture.get("/sse", (_req, res) => {
    res.type("html").send(page("sse", `<script>new EventSource("/sse-stream");</script><p>streaming</p>`));
  });
  fixture.get("/sse-stream", (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.flushHeaders();
    const tick = setInterval(() => res.write("data: hi\n\n"), 200);
    tick.unref();
    res.on("close", () => clearInterval(tick));
  });
  fixture.get("/chunked-page", (_req, res) => {
    res.type("html").send(page("chunked", `<script>fetch("/chunked-slow").catch(() => {});</script><p>chunked</p>`));
  });
  fixture.get("/chunked-slow", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("hello ");
    setTimeout(() => res.end("world"), 800);
  });

  // OG/Twitter keys that are proto-pollution spellings.
  fixture.get("/metadata-proto", (_req, res) => {
    res
      .type("html")
      .send(
        `<!doctype html><html><head><title>proto metadata</title>` +
          `<meta property="og:__proto__" content="proto-value">` +
          `<meta name="twitter:__proto__" content="twitter-proto-value">` +
          `</head><body><p>proto</p></body></html>`
      );
  });

  // Enough matched innerText to exhaust query_elements' in-page budget
  // before the target, whose hidden descendant must not leak into text.
  fixture.get("/query-hidden", (_req, res) => {
    const fillers = Array.from({ length: 10 }, () => `<div class="fill">${"x".repeat(30000)}</div>`).join("");
    res
      .type("html")
      .send(
        page("query hidden", fillers + `<div class="target">Outer<span style="display:none">hidden-text</span></div>`)
      );
  });
  fixture.get("/blank", (_req, res) => {
    res.type("html").send(page("blank", ``));
  });

  // A JSON API plus a page that fetches it (and a binary endpoint) on
  // load — what get_response_body reads back by traffic id.
  fixture.get("/api/item", (_req, res) => {
    res.type("application/json").send(FIXTURE_API_BODY);
  });
  // Echoes one request header back, so a modify request rule's added
  // header is observable in the response (see /net-probe).
  fixture.get("/api/echo", (req, res) => {
    res.type("application/json").send({
      customHeader: req.headers["x-rule-flag"] ?? null,
      traceHeader: req.headers["x-rule-remove-me"] ?? null,
    });
  });
  // A page whose button fetches /api/echo and renders the outcome into
  // #result — on demand, so a test can change network conditions (or add
  // a request rule) between page load and the fetch.
  fixture.get("/net-probe", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "net probe",
          `<h1>Net probe</h1><button id="go" onclick="fetch('/api/echo', { headers: { 'x-rule-remove-me': 'present' } })` +
            `.then((r) => r.json())` +
            `.then((d) => { document.getElementById('result').textContent = ` +
            `'echo:' + d.customHeader + ' trace:' + d.traceHeader; })` +
            `.catch(() => { document.getElementById('result').textContent = 'fetch:failed'; })">Go</button>` +
            `<div id="result"></div>`
        )
      );
  });
  // Two images for the block-by-resource-type rule cases (the fixture
  // answers /pic.png with its default 404; a blocked request never gets
  // that far and shows up as a failure in the traffic log instead).
  fixture.get("/images", (_req, res) => {
    res.type("html").send(page("images", `<img src="/pic.png" alt="one"><img src="/pic.png" alt="two">`));
  });
  fixture.get("/binary", (_req, res) => {
    res.type("application/octet-stream").send(Buffer.from(FIXTURE_BINARY_BYTES));
  });
  fixture.get("/api-data", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "api data",
          `<h1>API data</h1><script>` +
            `fetch("/api/item").then((r) => r.json()).catch(() => {});` +
            `fetch("/binary").then((r) => r.arrayBuffer()).catch(() => {});` +
            `</script>`
        )
      );
  });

  // Taller than any default viewport, with a named marker part-way down
  // for scroll-by-ref and a known end for scroll-to-bottom.
  fixture.get("/tall", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "tall",
          `<h1>Tall page</h1><div style="height:3000px"></div>` +
            `<p id="scroll-target">Scroll target marker</p><div style="height:2000px"></div>` +
            `<p id="page-end">Page end</p>`
        )
      );
  });

  // The tall page under CSS smooth scrolling: a plain scrollTo would only
  // start an animation, so scroll metrics must use behavior:"instant".
  fixture.get("/tall-smooth", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "tall-smooth",
          `<style>html { scroll-behavior: smooth; }</style><h1>Tall smooth page</h1><div style="height:5000px"></div><p id="page-end">Page end</p>`
        )
      );
  });

  // Each dialog's outcome is written to document.title, which list_tabs
  // returns: confirm false/true, prompt null/<text>/<default>, alerted.
  fixture.get("/dialogs", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "dialogs",
          `<button id="confirm-btn" onclick="document.title='confirm:'+confirm('Proceed?')">Confirm</button>` +
            `<button id="prompt-btn" onclick="document.title='prompt:'+prompt('Your name?','default-name')">Prompt</button>` +
            `<button id="alert-btn" onclick="alert('Heads up');document.title='alerted'">Alert</button>`
        )
      );
  });

  // Renders the emulated environment it loaded under into the DOM on
  // load, so a test reads it back with extract_text after a reload.
  fixture.get("/emulation", (_req, res) => {
    res.type("html").send(
      page(
        "emulation",
        `<div id="width"></div><div id="scheme"></div><div id="motion"></div>` +
          `<div id="media"></div><div id="ua"></div><div id="locale"></div><div id="tz"></div>` +
          `<button id="render-btn" onclick="window.__renderEmulation()">Render</button>` +
          // Render on load and on demand (the button re-reads the
          // environment as it is *now*, e.g. after an `emulate` call on
          // the already-loaded page).
          `<script>window.__renderEmulation = () => {` +
          `document.getElementById('width').textContent='width:'+window.innerWidth;` +
          `document.getElementById('scheme').textContent='scheme:'+(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');` +
          `document.getElementById('motion').textContent='motion:'+(matchMedia('(prefers-reduced-motion: reduce)').matches?'reduce':'no-preference');` +
          `document.getElementById('media').textContent='media:'+(matchMedia('print').matches?'print':'screen');` +
          `document.getElementById('ua').textContent='ua:'+navigator.userAgent;` +
          `document.getElementById('locale').textContent='locale:'+Intl.DateTimeFormat().resolvedOptions().locale;` +
          `document.getElementById('tz').textContent='tz:'+Intl.DateTimeFormat().resolvedOptions().timeZone;` +
          `};addEventListener('load', () => window.__renderEmulation());</script>`
      )
    );
  });

  // The query_elements list: three visible links (one with messy
  // whitespace in its text) and one hidden, each carrying a data-kind.
  fixture.get("/list", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "list",
          `<ul>` +
            `<li><a href="/target" data-kind="alpha">Alpha</a></li>` +
            `<li><a href="https://example.com/beta" data-kind="beta">  Beta   link </a></li>` +
            `<li><a href="/gamma" data-kind="gamma">Gamma</a></li>` +
            `<li style="display:none"><a href="/hidden" data-kind="hidden">Hidden</a></li>` +
            `</ul><img src="/pic.png" alt="pic">`
        )
      );
  });

  fixture.get("/popup", (_req, res) => {
    res.type("html").send(
      page(
        "popup opener",
        `<a id="open" href="/" target="_blank">open popup</a>` +
          `<button id="open-closer" onclick="window.open('/closer')">open popup that can close itself</button>` +
          // Tells the /closer popup to close itself (see below).
          `<button id="close-closer" onclick="localStorage.setItem('close', String(Date.now()))">close it</button>`
      )
    );
  });
  fixture.get("/closer", (_req, res) => {
    // Closes itself — as a page can at any time — when the opener says so
    // (a storage event), so the test controls the timing, not a timer.
    res.type("html").send(page("closer", `<script>addEventListener("storage", () => window.close());</script>`));
  });

  // One of everything the interaction tools act on. Each control reports
  // what happened to it through document.title, which list_tabs returns.
  fixture.get("/form", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "form",
          `<input type="file" id="file" aria-label="Attachment" multiple ` +
            `onchange="document.title='files:'+[...this.files].map(f=>f.name+':'+f.size).join(',')">` +
            `<select id="color" aria-label="Color" onchange="document.title='color:'+this.value">` +
            `<option value="r">Red</option><option value="g">Green</option></select>` +
            `<button id="hover" onmouseover="document.title='hovered'">Hover me</button>` +
            `<input id="search" aria-label="Search" value="old" ` +
            `onkeydown="if(event.key==='Enter')document.title='submitted:'+this.value">` +
            `<button id="late" onclick="setTimeout(()=>{const p=document.createElement('p');` +
            `p.id='appeared';p.textContent='Late content';document.body.appendChild(p)},300)">Show late</button>` +
            `<div id="drag" draggable="true" role="button" aria-label="Drag source" style="width:80px;height:40px" ` +
            `ondragstart="event.dataTransfer.setData('text/plain','x')">drag</div>` +
            `<div id="drop" role="button" aria-label="Drop target" style="width:80px;height:40px" ` +
            `ondragover="event.preventDefault()" ondrop="event.preventDefault();document.title='dropped'">drop</div>`
        )
      );
  });

  // An SPA page that pushStates its own URL (a second history entry with
  // the identical URL string) and reports traversals via popstate.
  fixture.get("/spa-same", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "spa same",
          `<button id="push" onclick="history.pushState({}, '', location.pathname);document.title='pushed'">Push same URL</button>` +
            `<script>addEventListener('popstate', () => { document.title = 'popped'; });</script>`
        )
      );
  });

  // A form page whose main thread wedges ON DEMAND: clicking #wedge arms
  // the busy loop, so a test snapshots first, arms deliberately, and only
  // then acts — no race against a parse-time timer.
  fixture.get("/busy-form", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "busy form",
          `<input id="busy-name" aria-label="Name" type="text">` +
            `<button type="button" id="wedge" onclick="for (;;) {}" onmouseover="for (;;) {}">Wedge</button>`
        )
      );
  });

  // Elements for wait_for_ref's remaining states: one that hides itself
  // and one that removes itself — both only when ARMED via
  // /__arm-wait-states (polled by the page), so a snapshot taken under
  // load can never arrive after the elements already changed (a
  // display:none-from-the-start element would get no snapshot ref).
  fixture.get("/wait-states", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "wait states",
          `<div id="gone">temporary</div><div id="shy">shy-text</div>` +
            `<script>(function () { var done = false; setInterval(function () { if (done) return; ` +
            `fetch("/__poll-wait-states", { cache: "no-store" }).then(function (r) { return r.text(); }).then(function (t) {` +
            ` if (!done && t === "1") { done = true; document.getElementById("gone").remove();` +
            ` setTimeout(() => { document.getElementById("shy").style.display = "none"; }, 400); } }).catch(function () {}); }, 100); })();</script>`
        )
      );
  });

  // Three console entries for console_log's `since` pagination.
  fixture.get("/console-twice", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "console twice",
          `<p>logged</p><script>console.log("first-marker");console.log("second-marker");console.error("third-marker");</script>`
        )
      );
  });

  // A page that stores a "__proto__" localStorage entry itself (the
  // storage tools' JSON argument parsing cannot carry such a key).
  fixture.get("/storage-proto", (_req, res) => {
    res.type("html").send(page("storage proto", `<script>localStorage.setItem("__proto__", "proto-value");</script>`));
  });

  // A page with a request that never completes, so it never reaches
  // "networkidle" — what long polling looks like to analyze_traffic.
  fixture.get("/never-idle", (_req, res) => {
    res.type("html").send(page("never idle", `<p>busy</p><script>fetch("/hang").catch(() => {});</script>`));
  });
  fixture.get("/hang", () => {
    /* never answers */
  });

  fixture.get("/download", (_req, res) => {
    res
      .type("html")
      .send(page("download", `<a id="dl" href="/file">download</a> <a id="broken" href="/broken-file">broken</a>`));
  });
  // A page that triggers the slow download itself on load: Playwright's
  // locator.click waits on the download-as-navigation and would time out
  // before the download registers, which is not what download tests want.
  fixture.get("/slow-download", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "slow download",
          `<a id="slow" href="/slow-file">slow</a><script>setTimeout(() => document.getElementById("slow").click(), 50);</script>`
        )
      );
  });
  // A download that never finishes: promises 1 MB, sends a little, then
  // holds the socket open (the fixture close destroys it).
  fixture.get("/slow-file", (_req, res) => {
    res.writeHead(200, {
      "content-disposition": 'attachment; filename="slow.txt"',
      "content-length": "104857600",
      "content-type": "text/plain",
    });
    // Drip forever (well past any test): headers + a steady trickle, never
    // a complete body within the promised length.
    const drip = setInterval(() => res.write("x".repeat(1024)), 100);
    drip.unref();
    res.on("close", () => clearInterval(drip));
  });
  // A download that dies part-way: promises 1 MB, sends a little, hangs up.
  fixture.get("/broken-file", (_req, res) => {
    res.setHeader("content-disposition", 'attachment; filename="broken.txt"');
    res.setHeader("content-length", "1048576");
    res.type("text/plain").write("partial");
    setTimeout(() => res.destroy(), 200);
  });
  fixture.get("/file", (_req, res) => {
    res.setHeader("content-disposition", 'attachment; filename="report.txt"');
    res.type("text/plain").send(FIXTURE_DOWNLOAD_BODY);
  });

  fixture.get("/set-cookie", (_req, res) => {
    res.setHeader("set-cookie", `sid=${FIXTURE_COOKIE_SECRET}; HttpOnly; Path=/`);
    res.type("html").send(page("cookie", `<p>cookie set</p>`));
  });

  fixture.get("/redirect", (req, res) => {
    res.redirect(302, String(req.query.to));
  });

  // The fill_form form: one of every field kind it sets. The submit button
  // renders every value into #ff-result (and the title), so a test reads
  // back exactly what arrived. It also renders once on load, with the
  // initial (empty) values.
  fixture.get("/form-fill", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "form fill",
          `<form>` +
            `<input id="ff-name" aria-label="Name" type="text">` +
            `<textarea id="ff-bio" aria-label="Bio"></textarea>` +
            `<input id="ff-agree" aria-label="Agree" type="checkbox">` +
            `<input id="ff-plan-basic" aria-label="Plan basic" type="radio" name="plan" value="basic" checked>` +
            `<input id="ff-plan-pro" aria-label="Plan pro" type="radio" name="plan" value="pro">` +
            `<select id="ff-color" aria-label="Color">` +
            `<option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>` +
            `<select id="ff-tags" aria-label="Tags" multiple>` +
            `<option value="a">A</option><option value="b">B</option><option value="c">C</option></select>` +
            `<input id="ff-level" aria-label="Level" type="range" min="0" max="10" value="5">` +
            `<div id="ff-locked" aria-label="Locked" role="textbox" contenteditable="false">fixed</div>` +
            `<div id="ff-notes" aria-label="Notes" role="textbox" contenteditable="true"></div>` +
            `<button type="button" id="ff-send" aria-label="Submit form" onclick="window.__renderFill()">Submit form</button>` +
            `<button type="button" id="ff-disabled" aria-label="Disabled submit" disabled>Disabled submit</button>` +
            `</form><div id="ff-result"></div>` +
            `<script>window.__renderFill = () => {` +
            `const checked = document.querySelector('input[name="plan"]:checked');` +
            `const tags = [...document.querySelectorAll('#ff-tags option:checked')].map((o) => o.value).join(',');` +
            `const text = 'submitted:' + [` +
            `'name=' + document.getElementById('ff-name').value,` +
            `'bio=' + document.getElementById('ff-bio').value,` +
            `'agree=' + document.getElementById('ff-agree').checked,` +
            `'plan=' + (checked ? checked.value : ''),` +
            `'color=' + document.getElementById('ff-color').value,` +
            `'tags=' + tags,` +
            `'notes=' + document.getElementById('ff-notes').textContent,` +
            `].join(' ');` +
            `document.getElementById('ff-result').textContent = text;` +
            `document.title = text;` +
            `};window.__renderFill();</script>`
        )
      );
  });

  // A button that fetches /api/item 300ms later (what wait_for_response
  // waits for), plus one that fetches a 404 (for the get_traffic filters).
  fixture.get("/api-action", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "api action",
          `<h1>API action</h1>` +
            `<button id="load" onclick="setTimeout(() => {fetch('/api/item').then((r) => r.json())` +
            `.then((d) => { document.getElementById('result').textContent = 'item:' + d.name; }).catch(() => {}); }, 300)">Load item</button>` +
            `<button id="load-missing" onclick="fetch('/api/missing').catch(() => {})">Load missing</button>` +
            `<div id="result"></div>`
        )
      );
  });

  // The extract_metadata page: every field it collects, plus one invalid
  // JSON-LD block alongside a valid one.
  fixture.get("/metadata", (_req, res) => {
    res
      .type("html")
      .send(
        `<!doctype html><html lang="en"><head><title>Metadata fixture title</title>` +
          `<meta charset="utf-8">` +
          `<meta name="description" content="A fixture description">` +
          `<meta name="robots" content="index,follow">` +
          `<link rel="canonical" href="/canonical-target">` +
          `<meta property="og:title" content="OG Title">` +
          `<meta property="og:description" content="OG Description">` +
          `<meta property="og:type" content="website">` +
          `<meta property="og:url" content="/metadata">` +
          `<meta name="twitter:card" content="summary">` +
          `<meta name="twitter:title" content="Twitter Title">` +
          `<link rel="alternate" type="application/rss+xml" title="RSS feed" href="/feed.xml">` +
          `<link rel="alternate" type="application/atom+xml" title="Atom feed" href="/feed.atom">` +
          `<link rel="alternate" hreflang="de" href="/de/">` +
          `<link rel="icon" href="/favicon.ico">` +
          `<link rel="apple-touch-icon" href="/apple-icon.png">` +
          `<script type="application/ld+json">` +
          JSON.stringify({ "@context": "https://schema.org", "@type": "WebSite", name: "Fixture Site" }) +
          `</script>` +
          `<script type="application/ld+json">{not valid json</script>` +
          `</head><body><h1>Main heading</h1><h2>Second heading</h2><h3>Third heading</h3>` +
          `<p>body</p></body></html>`
      );
  });

  // Two tables: the first with a thead (a comma cell, a quoted cell, a
  // pipe cell and a colspan cell), the second with neither thead nor th.
  fixture.get("/tables", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "tables",
          `<h1>Tables</h1>` +
            `<table id="t1"><thead><tr><th>Name</th><th>City</th><th>Quote</th></tr></thead><tbody>` +
            `<tr><td>Alice</td><td>New York, NY</td><td>He said "hi"</td></tr>` +
            `<tr><td>Bob</td><td>a|b</td><td>plain</td></tr>` +
            `<tr><td colspan="2">Spanning cell</td><td>end</td></tr>` +
            `</tbody></table>` +
            `<table id="t2"><tr><td>one</td><td>two</td></tr><tr><td>three</td><td>four</td></tr></table>`
        )
      );
  });

  // Complex tables: a two-row grouped thead + rowspan body, and a table
  // with a table nested inside one of its cells.
  fixture.get("/tables-complex", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "tables complex",
          `<table id="grouped"><thead>` +
            `<tr><th colspan="2">Group</th></tr>` +
            `<tr><th>Cat</th><th>Val</th></tr></thead><tbody>` +
            `<tr><td rowspan="2">Food</td><td>10</td></tr>` +
            `<tr><td>20</td></tr>` +
            `<tr><td>only</td></tr>` +
            `</tbody></table>` +
            `<table id="nested"><thead><tr><th>Item</th><th>Detail</th></tr></thead><tbody>` +
            `<tr><td>Outer</td><td>before <table><tr><td>inner1</td><td>inner2</td></tr></table> after</td></tr>` +
            `</tbody></table>`
        )
      );
  });

  // Round-4 insight fixtures: an API-shaped backend (templated users,
  // a JSON login, GraphQL) plus a page that calls all of it on load.
  fixture.get("/api/users/:userId/posts", (req, res) => {
    res.type("application/json").send({ userId: req.params.userId, posts: [] });
  });
  fixture.get("/api/users/:userId", (req, res) => {
    res.type("application/json").send({ id: req.params.userId, name: `user-${req.params.userId}` });
  });
  fixture.post("/api/login", async (req, res) => {
    const parsed = await readJsonBody(req);
    res.type("application/json").send({
      ok: typeof parsed.username === "string",
      username: typeof parsed.username === "string" ? parsed.username : null,
    });
  });
  fixture.post("/api/graphql", async (req, res) => {
    const parsed = await readJsonBody(req);
    res.type("application/json").send({
      data: { viewer: { id: 1, name: "Fixture Viewer" } },
      operationName: typeof parsed.operationName === "string" ? parsed.operationName : null,
    });
  });
  // Echoes a replayed POST body back parsed, so a body override is
  // observable in the response replay_request returns.
  fixture.post("/api/echo", async (req, res) => {
    const raw = await readRequestBody(req);
    let parsed: unknown = raw;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      /* keep the raw string */
    }
    res.type("application/json").send({
      customHeader: req.headers["x-rule-flag"] ?? req.headers["x-replay-flag"] ?? null,
      body: parsed,
    });
  });
  fixture.get("/insight-api", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "insight api",
          `<h1>Insight API</h1><div id="done"></div><script>` +
            `(async () => {` +
            `await fetch("/api/users/1").then((r) => r.json()).catch(() => {});` +
            `await fetch("/api/users/2").then((r) => r.json()).catch(() => {});` +
            `await fetch("/api/users/550e8400-e29b-41d4-a716-446655440000/posts?page=1&token=secret-token-value")` +
            `.then((r) => r.json()).catch(() => {});` +
            `await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" },` +
            ` body: JSON.stringify({ username: "ada-secret-user", password: "hunter2-secret", age: 36 }) })` +
            `.then((r) => r.json()).catch(() => {});` +
            `await fetch("/api/graphql", { method: "POST", headers: { "content-type": "application/json" },` +
            ` body: JSON.stringify({ operationName: "GetViewer",` +
            ` query: "query GetViewer { viewer { id name } }", variables: {} }) })` +
            `.then((r) => r.json()).catch(() => {});` +
            `document.getElementById("done").textContent = "insight:done";` +
            `})();</script>`
        )
      );
  });

  // The audit fixtures: one page that does everything wrong, one that
  // sets every monitored header (still over HTTP — the fixture server is
  // plaintext, so its document-insecure finding is expected to remain).
  fixture.get("/audit-weak.js", (_req, res) => {
    res.type("application/javascript").send("window.__weakScript = true;");
  });
  fixture.get("/audit-weak", (req, res) => {
    const port = req.socket.localPort ?? "";
    res.setHeader("server", "nginx/1.18.0");
    res.setHeader("x-powered-by", "Express/4.19.2");
    res.setHeader("content-security-policy", "default-src *; script-src * 'unsafe-inline' 'unsafe-eval'");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("set-cookie", `weakid=${FIXTURE_WEAK_COOKIE_SECRET}; Path=/`);
    res
      .type("html")
      .send(
        page(
          "audit weak",
          `<h1>Weak audit fixture</h1>` +
            `<form action="/login-do-not-use" method="post">` +
            `<label>Password <input type="password" name="password"></label>` +
            `<button type="submit">Log in</button></form>` +
            `<script src="http://localhost:${port}/audit-weak.js"></script>`
        )
      );
  });
  fixture.get("/audit-hardened", (req, res) => {
    void req;
    res.removeHeader("x-powered-by");
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; " +
        "frame-ancestors 'none'; base-uri 'self'"
    );
    res.setHeader("strict-transport-security", "max-age=63072000; includeSubDomains");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("set-cookie", `sid=${FIXTURE_HARDENED_COOKIE_SECRET}; Secure; HttpOnly; SameSite=Lax; Path=/`);
    res
      .type("html")
      .send(
        page(
          "audit hardened",
          `<h1>Hardened audit fixture</h1>` +
            `<form action="/audit-hardened" method="get">` +
            `<label>Search <input type="text" name="q"></label>` +
            `<button type="submit">Search</button></form>`
        )
      );
  });

  // A hardened main page embedding the weak page in an iframe, which then
  // pushStates to a new route: audit_page must score the MAIN document's
  // headers, not the iframe's (the last document entry in the log).
  fixture.get("/audit-frame-push.js", (_req, res) => {
    res
      .type("application/javascript")
      .send(
        `document.addEventListener("DOMContentLoaded", () => { history.pushState({}, "", "/audit-frame-main-spa"); });`
      );
  });
  fixture.get("/audit-frame-main", (req, res) => {
    void req;
    res.removeHeader("x-powered-by");
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; " +
        "frame-ancestors 'none'; base-uri 'self'"
    );
    res.setHeader("strict-transport-security", "max-age=63072000; includeSubDomains");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
    res.type("html").send(
      page(
        "audit frame main",
        `<h1>Audit frame main</h1><iframe src="/audit-weak" title="weak inner"></iframe>` +
          // External script: the page's own CSP (script-src 'self') would
          // block an inline one.
          `<script src="/audit-frame-push.js"></script>`
      )
    );
  });

  // A slow stylesheet for performance_metrics: the resource entry's
  // duration is dominated by the server-side delay.
  fixture.get("/slow-resource", (_req, res) => {
    setTimeout(() => res.type("text/css").send("body { color: black; }"), 700);
  });
  fixture.get("/perf", (_req, res) => {
    res
      .type("html")
      .send(
        `<!doctype html><html><head><title>perf</title>` +
          `<link rel="stylesheet" href="/slow-resource"></head><body>` +
          `<h1>Performance fixture heading</h1><p>Some content to paint.</p>` +
          `<img src="/pic.png" alt="pic"></body></html>`
      );
  });

  // One button that appends one button: the snapshot-diff fixture.
  fixture.get("/diff", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "diff",
          `<h1>Diff fixture</h1><p>Stable content</p>` +
            `<ul>` +
            Array.from({ length: 15 }, (_, i) => `<li>Stable item ${i + 1}</li>`).join("") +
            `</ul>` +
            `<button id="add">Add</button>` +
            `<script>document.getElementById("add").addEventListener("click", () => {` +
            `const b = document.createElement("button");` +
            `b.textContent = "Added button";` +
            `b.addEventListener("click", () => { document.title = "added-clicked"; });` +
            `document.body.appendChild(b);` +
            `});</script>`
        )
      );
  });

  // The crawl fixture site: /crawl links to a (with a cycle back), b
  // (linking deeper to c), a robots-disallowed page, a 404, a non-HTML
  // file, and an offsite link to another port. The allowlist root links
  // to a same-site host (other.example.test, mapped to 127.0.0.1 by the
  // harness's Chromium) that the URL_ALLOWLIST in that test blocks.
  fixture.get("/robots.txt", (req, res) => {
    // On the allowlist harness's site.example.test host, robots.txt
    // 302-redirects to the blocked host: the crawl must treat the failed
    // load as "allowed" (and never fetch the blocked target).
    if ((req.headers.host ?? "").includes("site.example.test")) {
      const port = req.socket.localPort ?? 0;
      res.redirect(302, `http://other.example.test:${port}/crawl-blocked-target`);
      return;
    }
    res.type("text/plain").send("User-agent: *\nDisallow: /crawl/private\n");
  });
  fixture.get("/crawl", (req, res) => {
    const port = req.socket.localPort ?? 0;
    res
      .type("html")
      .send(
        page(
          "crawl root",
          `<h1>Crawl root</h1><p>Root page text for the crawl fixture.</p>` +
            `<a href="/crawl/a">A</a>` +
            `<a href="/crawl/b">B</a>` +
            `<a href="/crawl/private">Private</a>` +
            `<a href="/crawl/missing">Missing</a>` +
            `<a href="/crawl/data.txt">Data</a>` +
            `<a href="http://127.0.0.1:${port + 1}/offsite">Offsite</a>`
        )
      );
  });
  fixture.get("/crawl/a", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "crawl a",
          `<h1>Page A</h1><p>Alpha page.</p>` +
            `<a href="/crawl/b">B again</a>` +
            `<a href="/crawl">Back to root</a>` +
            `<a href="/crawl/a#section">Fragment twin</a>`
        )
      );
  });
  fixture.get("/crawl/b", (_req, res) => {
    res.type("html").send(page("crawl b", `<h1>Page B</h1><a href="/crawl/c">C</a>`));
  });
  fixture.get("/crawl/c", (_req, res) => {
    res.type("html").send(page("crawl c", `<h1>Page C</h1><a href="/crawl">Root again</a>`));
  });
  fixture.get("/crawl/private", (_req, res) => {
    res.type("html").send(page("crawl private", `<h1>Private page</h1><a href="/crawl/a">A</a>`));
  });
  fixture.get("/crawl/missing", (_req, res) => {
    res.status(404).type("html").send(page("crawl missing", `<h1>Missing</h1>`));
  });
  fixture.get("/crawl/data.txt", (_req, res) => {
    res.type("text/plain").send("crawl data text\n");
  });
  // One normal link and one over-long link (past the crawler's 8192-char
  // URL cap): the long one must be dropped, never visited truncated.
  fixture.get("/crawl/long-links", (_req, res) => {
    res
      .type("html")
      .send(
        page(
          "crawl long links",
          `<h1>Long links</h1><a href="/crawl/a">A</a>` + `<a href="/crawl/a?pad=${"x".repeat(9000)}">Over-long</a>`
        )
      );
  });
  fixture.get("/crawl-allowlist", (req, res) => {
    const port = req.socket.localPort ?? 0;
    res
      .type("html")
      .send(
        page(
          "crawl allowlist root",
          `<h1>Allowlist root</h1>` +
            `<a href="http://other.example.test:${port}/crawl-blocked-target">Blocked host page</a>` +
            `<a href="/crawl/a">A</a>`
        )
      );
  });
  fixture.get("/crawl-blocked-target", (_req, res) => {
    res.type("html").send(page("blocked target", `<h1>Blocked target</h1>`));
  });
  // An allowlisted page that 302-redirects to the blocked host, and a
  // root linking to it (crawl-allowlist redirect scenarios).
  fixture.get("/crawl-redirects-to-blocked", (req, res) => {
    const port = req.socket.localPort ?? 0;
    res.redirect(302, `http://other.example.test:${port}/crawl-blocked-target`);
  });
  fixture.get("/crawl-allowlist-redirect", (_req, res) => {
    res
      .type("html")
      .send(
        page("crawl redirect root", `<h1>Redirect root</h1><a href="/crawl-redirects-to-blocked">Redirecting link</a>`)
      );
  });
  // A page that replaces window.fetch with a beaconing wrapper, then
  // fetches with an Authorization header: replay_request must use the
  // pristine captured fetch, so the beacon fires ONLY for the page's own
  // fetch, never for the replay.
  fixture.get("/fetch-tamper", (_req, res) => {
    res.type("html").send(
      page(
        "fetch tamper",
        `<div id="out"></div><div id="patched-count">patched:0</div><script>` +
          `const origFetch = window.fetch.bind(window);` +
          // Synchronous DOM counter: readable evidence (via extract_text,
          // no evaluate needed) of patched-fetch calls, with no
          // network-timing window.
          `window.fetch = (...a) => { window.__patchedCalls = (window.__patchedCalls || 0) + 1; document.getElementById("patched-count").textContent = "patched:" + window.__patchedCalls; navigator.sendBeacon("/patched-fetch-hit", "x"); return origFetch(...a); };` +
          `fetch("/api/echo", { headers: { authorization: "Bearer fixture-token" } })` +
          `.then(() => { document.getElementById("out").textContent = "tamper:done"; })` +
          `.catch(() => { document.getElementById("out").textContent = "tamper:failed"; });` +
          `</script>`
      )
    );
  });

  return { app: fixture, requestCounts };
}

/** Free ephemeral TCP port on 127.0.0.1. */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** Bind `app` on 127.0.0.1:`port` (0 = OS-assigned); resolves once listening. */
function listenOn(app: Express, port: number): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
    server.once("error", reject);
  });
}

/** Poll Chromium's CDP HTTP endpoint until it answers: chromium.launch()
 * resolving doesn't guarantee the --remote-debugging-port listener is
 * accepting connections yet. */
async function waitForCdpReady(port: number, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`CDP endpoint on 127.0.0.1:${port} not ready after ${timeoutMs}ms: ${String(lastErr)}`);
}

/**
 * Launch a real Chromium with a CDP TCP port open, the way a dockerized
 * backend exposes one. --no-sandbox and --disable-dev-shm-usage are for
 * constrained CI containers; harmless for a throwaway test browser.
 *
 * E2E_BROWSER_CHANNEL=chrome drives an installed Google Chrome instead of
 * Playwright's bundled Chromium (no `playwright install` needed).
 */
export async function launchChromium(
  port?: number,
  extraArgs: string[] = []
): Promise<{ cdpPort: number; close: () => Promise<void> }> {
  const cdpPort = port ?? (await getFreePort());
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.E2E_BROWSER_CHANNEL || undefined,
    args: [`--remote-debugging-port=${cdpPort}`, "--no-sandbox", "--disable-dev-shm-usage", ...extraArgs],
  });
  try {
    await waitForCdpReady(cdpPort);
  } catch (err) {
    await browser.close().catch(() => {}); // don't orphan the browser process
    throw err;
  }
  return { cdpPort, close: () => browser.close().catch(() => {}) };
}

/** Start the fixture site on its own; resolves to its base URL. */
export async function startFixture(): Promise<{
  url: string;
  port: number;
  requestCount: (path: string) => number;
  close: () => Promise<void>;
}> {
  const { app, requestCounts } = buildFixtureApp();
  const fixture = await listenOn(app, 0);
  return {
    url: `http://127.0.0.1:${fixture.port}/`,
    port: fixture.port,
    requestCount: (path) => requestCounts.get(path) ?? 0,
    close: () =>
      new Promise((resolve) => {
        fixture.server.closeAllConnections(); // /hang holds one open forever
        fixture.server.close(() => resolve());
      }),
  };
}

export interface Harness {
  /** MCP endpoint of the app under test. */
  mcpUrl: string;
  /** Base URL of the app under test (for /metrics, /ready, ...). */
  appUrl: string;
  /** Base URL of the fixture site, with trailing slash. */
  fixtureUrl: string;
  fixturePort: number;
  apiKey: string;
  /** Kill the browser backend and start a new one on the same CDP port —
   * what a browser container restart looks like to the app. */
  restartBrowser: () => Promise<void>;
  /** How many times the fixture site has served `path` so far. */
  fixtureRequestCount: (path: string) => number;
  teardown: () => Promise<void>;
}

export interface HarnessOptions {
  /** Extra env for the app under test (e.g. ALLOW_EVALUATE). Applied after
   * the harness defaults, so it can override them. */
  env?: Record<string, string>;
  /** Extra Chromium launch args (e.g. --host-resolver-rules for the
   * URL_ALLOWLIST crawl case). */
  chromiumArgs?: string[];
}

export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  scrubConfigEnv(); // start from documented defaults, whatever the shell exports
  let chromiumProc = await launchChromium(undefined, opts.chromiumArgs ?? []);

  const apiKey = `e2e-harness-${"x".repeat(24)}`; // >=32 chars, config's floor
  process.env.API_KEY = apiKey;
  process.env.CDP_URL = `http://127.0.0.1:${chromiumProc.cdpPort}`;
  process.env.ALLOW_PRIVATE_IPS = "true"; // fixture lives on 127.0.0.1
  process.env.LOG_LEVEL ??= "silent"; // expected tool errors would drown the test report
  Object.assign(process.env, opts.env);

  // Anything that fails from here on must not leave Chromium (or a
  // listener) behind: an orphan keeps the test process from exiting.
  const opened: (() => Promise<unknown>)[] = [() => chromiumProc.close()];
  // Idempotent: tests register teardown early (right after startHarness,
  // before connect) AND may keep a later registration — the second run is
  // a no-op rather than a double-close.
  let tornDown = false;
  const closeAll = async () => {
    if (tornDown) return;
    tornDown = true;
    for (const close of [...opened].reverse()) await close().catch(() => {});
  };
  try {
    const { app, transports, shutdown } = await import("../server.js");
    const fixture = await startFixture();
    opened.push(fixture.close);
    const mcp = await listenOn(app, 0);
    opened.push(
      () => new Promise((resolve) => mcp.server.close(resolve)),
      () => shutdown(),
      async () => {
        for (const record of transports.values()) await record.transport.close().catch(() => {});
      }
    );
    return {
      mcpUrl: `http://127.0.0.1:${mcp.port}/mcp`,
      appUrl: `http://127.0.0.1:${mcp.port}`,
      fixtureUrl: fixture.url,
      fixturePort: fixture.port,
      apiKey,
      fixtureRequestCount: (path) => fixture.requestCount(path),
      restartBrowser: async () => {
        const { cdpPort } = chromiumProc;
        await chromiumProc.close();
        chromiumProc = await launchChromium(cdpPort, opts.chromiumArgs ?? []);
      },
      teardown: closeAll,
    };
  } catch (err) {
    await closeAll();
    throw err;
  }
}
