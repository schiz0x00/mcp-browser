# Client config examples

Ready-to-copy MCP client configs for connecting to an mcp-browser
deployment (HTTP mode) or a local instance (stdio mode).

| Host | File | Modes |
|:--|:--|:--|
| Claude Code | [`claude-code.json`](./claude-code.json) | HTTP, stdio |
| Claude Desktop | [`claude-desktop.json`](./claude-desktop.json) | stdio (via mcp-remote for HTTP) |
| Cursor | [`cursor.json`](./cursor.json) | HTTP, stdio |
| Windsurf | [`windsurf.json`](./windsurf.json) | HTTP, stdio |
| Cline (VS Code) | [`cline.json`](./cline.json) | HTTP, stdio |
| mcp-remote bridge | [`mcp-remote.md`](./mcp-remote.md) | HTTP -> stdio bridge |

Every file uses the placeholder domain `mcp.example.com` and the
placeholder key `YOUR_KEY_HERE` -- replace both before using. See the
main [README](../README.md#connect-claude-code) for how to provision a
real deployment and key.

> [!NOTE]
> stdio entries (marked `_comment` in the JSON, since JSON has no native
> comments) point at `npx -y mcp-browser@<x.y.z> --stdio` — replace
> `<x.y.z>` with an exact, vetted release version. Unpinned `npx` runs
> whatever the latest release is (with your privileges, on every client
> start); the same applies to the `mcp-remote` bridge below. That flag
> needs a release that includes it — anything after 1.0.0. Older installs
> should stay on the HTTP entries.

To use the second backend with a host whose file only shows `browser-a`,
duplicate that block, name it `browser-b`, and change `mcp-a` to `mcp-b` in
the URL.

**Running from a checkout.** Until a release newer than 1.0.0 is on npm,
build the repository (`corepack enable && pnpm install && pnpm run build`)
and replace `"command": "npx", "args": ["-y", "mcp-browser@<x.y.z>", "--stdio"]`
with `"command": "node", "args": ["/path/to/mcp-browser/dist/cli.js", "--stdio"]`.

**Local pages.** The SSRF guard blocks `localhost` and private addresses by
default. To drive an app on your own machine, add `"ALLOW_PRIVATE_IPS": "true"`
to the stdio entry's `env`.

[`config.example.yaml`](./config.example.yaml) is a starting point for the
server's own `--config` file, not a client config.

## Connection modes

**HTTP mode** talks to a deployed mcp-browser instance (Caddy + Docker
Compose, see the repo root) over `https://<domain>/mcp-a/mcp` or
`/mcp-b/mcp`, authenticated with an `x-api-key` header. Use this when the
browser backend runs on a server -- shared across a team, always-on, no
local Chrome required.

**stdio mode** runs `mcp-browser` as a local process instead of an HTTP
client:

```bash
CDP_URL=http://127.0.0.1:9222 npx mcp-browser@<x.y.z> --stdio
```

It needs a Chrome reachable via `CDP_URL` -- start one locally with
`--remote-debugging-port=9222`. To use the Docker backend's CDP port
instead, expose it **loopback-only** (e.g. publish
`127.0.0.1:9222:9222`) or reach it through an SSH tunnel — never bind a
CDP port on a LAN-facing interface: unauthenticated CDP is full control
of the browser, bypassing the API key and the SSRF guard entirely (the
bundled compose file keeps CDP ports off the host network for this
reason). Use an `http://` URL for a local Chrome:
stock Chrome only accepts CDP endpoints resolved through its `/json/version`
endpoint, not a bare `ws://host:port`. Use this for local development, or any
host that only speaks stdio and you don't want to run a server.

**Hosts that only speak stdio** (Claude Desktop, and any client without
HTTP/SSE support) can still reach an HTTP deployment through the
[`mcp-remote`](./mcp-remote.md) bridge -- it runs locally as a stdio
process and proxies to the remote HTTP endpoint.

## Where each host reads its config

| Host | Config path |
|:--|:--|
| Claude Code | `.mcp.json` in the project root |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) / `%APPDATA%\Claude\claude_desktop_config.json` (Windows) |
| Cursor | `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global) |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Cline | `cline_mcp_settings.json` under the extension's VS Code global storage, or via the Cline settings UI |

Copy the relevant block(s) from this directory's JSON files into your
host's own config file -- don't point a host directly at these examples.
