// WebSocket capture with native page sockets (the guard does not route them).
import test from "node:test";
import { websocketSuite } from "./websocket-suite";

test("mcp-browser e2e: WebSocket messages, native sockets", (t) =>
  websocketSuite(t, { SSRF_GUARD_WEBSOCKETS: "false" }, false));
