// WebSocket capture with the SSRF guard routing page sockets: `127.0.0.1` is
// allowed, `localhost` is not.
import test from "node:test";
import { websocketSuite } from "./websocket-suite";

test("mcp-browser e2e: WebSocket messages, routed by the guard", (t) =>
  websocketSuite(t, { URL_ALLOWLIST: "127.0.0.1" }, true));
