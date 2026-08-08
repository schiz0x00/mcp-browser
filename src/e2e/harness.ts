// Reusable E2E harness (P2): boots a real Chromium (via the `playwright`
// devDependency — NOT the runtime's `playwright-core`, which has no bundled
// browser binaries), starts a local fixture page to drive `navigate` /
// `analyze_traffic` against, then boots the actual mcp-browser HTTP app
// in-process pointed at that Chromium's CDP port. Tests drive the app as a
// real MCP client — see mcp-client.ts.
//
// Env (API_KEY, PORT, CDP_URL, ALLOW_PRIVATE_IPS) must be set before the
// first import of "../server": config.ts is a frozen singleton parsed once
// at import time (see src/config.ts). That's why "../server" is imported
// dynamically from inside startHarness(), after env is set, rather than as
// a normal top-level `import` — a top-level import compiles (tsconfig
// targets commonjs) to a `require()` that runs as soon as this module
// loads, before startHarness() has had a chance to run. Contrast with
// src/selftest.ts, which sets env in plain statements textually before its
// top-level imports — that works there only because that setup is
// synchronous; ours isn't, since finding free ports and launching Chromium
// both require awaiting.
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import type { Server } from "node:http";
import express, { type Express } from "express";
import { chromium } from "playwright";

/** Marker asserted on by navigate.test.ts's get_html case. */
export const FIXTURE_MARKER = "MCP_BROWSER_E2E_FIXTURE_MARKER";
/** Emitted via console.log on fixture page load; asserted on by snapshot.test.ts's console_log case. */
export const FIXTURE_CONSOLE_MARKER = "MCP_BROWSER_E2E_CONSOLE_MARKER";
/** Distinctive paragraph text; asserted on by snapshot.test.ts's extract_text case. */
export const FIXTURE_BODY_TEXT = "This paragraph exists for the extract_text E2E case.";

function buildFixtureApp(): Express {
  const fixture = express();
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
        // action navigates the page away on click, which would blow away
        // every ref the test just resolved — button clicks in the E2E tests
        // below should mutate in place, not navigate.
        `<button type="button" id="submit-btn">Submit</button>` +
        `</form>` +
        `<script>console.log(${JSON.stringify(FIXTURE_CONSOLE_MARKER)});</script>` +
        `</body></html>`
    );
  });
  return fixture;
}

/** Free ephemeral TCP port on 127.0.0.1. Exported for stealth.test.ts, which
 * boots the app on its own without the rest of this harness (it points at a
 * real external stealth CDP backend instead of a locally-launched one). */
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

/** Poll Chromium's CDP HTTP endpoint until it answers, bounding the race
 * between chromium.launch() resolving and its --remote-debugging-port
 * listener actually accepting connections. Cheap insurance against exactly
 * the kind of cold-start flakiness real process launches have that a launch
 * promise resolving "successfully" doesn't fully rule out. */
async function waitForCdpReady(port: number, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`CDP endpoint on 127.0.0.1:${port} not ready after ${timeoutMs}ms: ${String(lastErr)}`);
}

export interface Harness {
  mcpUrl: string;
  fixtureUrl: string;
  apiKey: string;
  teardown: () => Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const [cdpPort, appPort] = await Promise.all([getFreePort(), getFreePort()]);

  // Real Chromium process, launched with an extra CDP TCP port alongside
  // Playwright's own default pipe-based control channel (Chromium runs both
  // transports concurrently without conflict — the same technique
  // Playwright's own test suite uses to exercise connectOverCDP). The app
  // under test talks to that port completely independently, via its normal
  // playwright-core connectOverCDP() call, exactly as it would to a
  // dockerized Obscura/CloakBrowser backend in production. --no-sandbox and
  // --disable-dev-shm-usage are defensive for constrained CI/sandbox
  // containers that block user namespaces or ship a tiny /dev/shm; harmless
  // for a throwaway test browser that holds no real secrets.
  const pwBrowser = await chromium.launch({
    headless: true,
    args: [`--remote-debugging-port=${cdpPort}`, "--no-sandbox", "--disable-dev-shm-usage"],
  });
  await waitForCdpReady(cdpPort);

  const apiKey = `e2e-harness-${"x".repeat(24)}`; // >=32 chars, well past config's floor
  process.env.API_KEY = apiKey;
  process.env.PORT = String(appPort);
  process.env.CDP_URL = `http://127.0.0.1:${cdpPort}`;
  process.env.ALLOW_PRIVATE_IPS = "true"; // fixture lives on 127.0.0.1

  const { app, transports, shutdown } = await import("../server");

  const fixture = await listenOn(buildFixtureApp(), 0);
  const mcp = await listenOn(app, appPort);

  const teardown = async () => {
    for (const record of transports.values()) {
      await record.transport.close().catch(() => {});
    }
    await shutdown().catch(() => {});
    await new Promise((resolve) => mcp.server.close(resolve));
    await new Promise((resolve) => fixture.server.close(resolve));
    await pwBrowser.close().catch(() => {});
  };

  return {
    mcpUrl: `http://127.0.0.1:${mcp.port}/mcp`,
    fixtureUrl: `http://127.0.0.1:${fixture.port}/`,
    apiKey,
    teardown,
  };
}
