# mcp-remote bridge

[`mcp-remote`](https://github.com/geelen/mcp-remote) lets stdio-only MCP
clients -- Claude Desktop, or any host without HTTP/SSE transport support
-- connect to an HTTP-based MCP server, like this project's deployment.

## What it is

A small Node CLI, run via `npx`, that speaks stdio to the client and
streamable-HTTP/SSE to the remote server. Point it at a remote MCP URL and
it behaves like a local stdio MCP server to whatever client launched it --
no code changes on either end.

## Installation

Nothing to install ahead of time; `npx` fetches it on demand. Confirm it
resolves:

```bash
npx -y mcp-remote --version
```

## Bridging to this project

```bash
npx -y mcp-remote https://mcp.example.com/mcp-a/mcp --header "x-api-key:YOUR_KEY_HERE"
```

Swap `mcp-a` for `mcp-b` to bridge to the other backend. Replace
`mcp.example.com` and `YOUR_KEY_HERE` with your real domain and `API_KEY`.

## Header syntax

Pass the API key with `--header "name:value"` -- no space after the colon
is the safest form across shells and Windows argument parsing:

```
--header "x-api-key:YOUR_KEY_HERE"
```

## Wiring it into a client config

Any stdio-only host (see `claude-desktop.json` in this directory) runs it
as a regular local server entry:

```json
{
  "mcpServers": {
    "browser-a-http-via-remote": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://mcp.example.com/mcp-a/mcp",
        "--header",
        "x-api-key:YOUR_KEY_HERE"
      ]
    }
  }
}
```
