# mcp-browser

Dev-only hybrid **MCP server** with dual headless browser backends for Claude Code — 
[Obscura](https://github.com/h4ckf0r0day/obscura) (generic) and 
[CloakBrowser](https://github.com/CloakHQ/CloakBrowser) (stealth/anti-detection).

```
Claude Code (VSCode) ──HTTPS MCP──▶ Caddy ──┬──▶ mcp-browser ──CDP──▶ Obscura
                                            └──▶ mcp-cloak ──CDP──▶ CloakBrowser
```

Routes:
- `https://mcp.domain.xyz/mcp-a/mcp` → Obscura (generic browsing)
- `https://mcp.domain.xyz/mcp-b/mcp` → CloakBrowser (stealth mode)

> Not for production. No sandboxing of `evaluate`, optional auth only.

## Tools exposed

| Tool | Purpose |
|------|---------|
| `navigate` | Go to a URL |
| `analyze_traffic` | Navigate + capture the full request/response log + summary |
| `get_traffic` | Return the accumulated log (filter by url substring / resource type) |
| `clear_traffic` | Reset the log |
| `click` | Click a CSS selector |
| `get_html` | Dump current page HTML |
| `evaluate` | Run JS in the page |
| `screenshot` | PNG screenshot |

## Run

### Docker (recommended — starts both browsers + Caddy)

```bash
docker compose up -d --build
```

This launches:
- Obscura on `127.0.0.1:9222` (generic CDP)
- CloakBrowser on `127.0.0.1:9223` (stealth CDP)
- Two MCP servers (`mcp-browser` and `mcp-cloak`) behind Caddy on `https://mcp.domain.xyz` (after DNS + cert provisioning)

## Connect Claude Code

Register both servers in your project `.mcp.json`:

```json
{
  "mcpServers": {
    "browser-a": {
      "type": "http",
      "url": "https://mcp.domain.xyz/mcp-a/mcp",
      "headers": { "x-api-key": "YOUR_KEY" }
    },
    "browser-b": {
      "type": "http",
      "url": "https://mcp.domain.xyz/mcp-b/mcp",
      "headers": { "x-api-key": "YOUR_KEY" }
    }
  }
}
```

Ask Claude: *"use browser-b to visit example.com and analyze the traffic"* — it will route to CloakBrowser (stealth). *"use browser-a to screenshot example.com"* routes to Obscura.

## Deploy on VPS

```bash
scp -r mcp-browser user@YOUR_VPS:~/
ssh user@YOUR_VPS
cd mcp-browser

# Configure
cp .env.example .env
sed -i "s/^API_KEY=.*/API_KEY=$(openssl rand -hex 24)/" .env
cat .env   # note the API_KEY

# Deploy with Caddy (auto-HTTPS via Let's Encrypt)
# DNS must point mcp.domain.xyz → YOUR_VPS_IP
docker compose up -d --build

# Verify both are running
docker compose logs -f caddy   # watch cert provisioning
curl https://mcp.domain.xyz/mcp-a/health
curl https://mcp.domain.xyz/mcp-b/health
```

Then update your project `.mcp.json` with the VPS URL and API key from `.env`.
