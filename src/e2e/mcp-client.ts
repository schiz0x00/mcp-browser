// Thin MCP-over-HTTP client wrapper for the E2E tests. Real client, real
// initialize handshake, real session id — driven at the same SDK boundary a
// real MCP host (Claude Desktop, an IDE, etc.) would use.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// The SDK's callTool() result type is precise (a zod-inferred discriminated
// union over content block kinds) but awkward for test call sites that just
// want `.text` / `.data`. Narrowed at this boundary the same way
// src/server.ts's registerTool wrapper casts at the SDK boundary once so
// call sites don't have to.
export interface ToolContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export interface Driver {
  callTool(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

export async function connect(opts: { url: string; apiKey: string }): Promise<Driver> {
  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    requestInit: { headers: { "x-api-key": opts.apiKey } },
  });
  const client = new Client({ name: "mcp-browser-e2e", version: "0.0.1" });
  await client.connect(transport); // sends `initialize`, captures the session id internally

  return {
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
      const result = (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
      if (result.isError) {
        throw new Error(`tool "${name}" returned an error: ${JSON.stringify(result.content)}`);
      }
      return result;
    },
    async close(): Promise<void> {
      await client.close();
    },
  };
}
