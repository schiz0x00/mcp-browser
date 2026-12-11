// Thin MCP-over-HTTP client wrapper for the tests. Real client, real
// initialize handshake, real session id — driven at the same SDK boundary a
// real MCP host (Claude Desktop, an IDE, etc.) would use.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// The SDK's callTool() result type is precise (a discriminated union over
// content block kinds) but awkward for test call sites that just want
// `.text` / `.data`, so it is narrowed once at this boundary.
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

/** Width and height of a base64 PNG, read from its IHDR chunk. */
export function pngSize(base64: string): { width: number; height: number } {
  const buf = Buffer.from(base64, "base64");
  if (buf.subarray(1, 4).toString("latin1") !== "PNG") throw new Error("not a PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Poll until `check` returns something truthy — for what the browser does
 * asynchronously after a tool call returns (popups, downloads, responses). */
export async function eventually<T>(
  check: () => Promise<T | undefined | false>,
  what: string,
  timeoutMs = 10000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    const value = await check().catch((err: unknown) => {
      lastError = err;
      return undefined;
    });
    if (value) return value;
    if (Date.now() > deadline) {
      // Name the last underlying failure: a persistent shape/protocol
      // error from the check itself is a breakage, not a slow condition,
      // and reporting it as a bare timeout hides the root cause.
      const detail =
        lastError !== undefined
          ? `: last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
          : "";
      throw new Error(`timed out waiting for ${what}${detail}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export interface PromptInfo {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface PromptResult {
  description?: string;
  messages: { role: string; content: { type: string; text?: string } }[];
}

export interface ResourceInfo {
  uri: string;
  name: string;
  mimeType?: string;
  description?: string;
}

export interface ResourceTemplateInfo {
  uriTemplate: string;
  name: string;
  mimeType?: string;
  description?: string;
}

export interface ProgressInfo {
  progress: number;
  total?: number;
  message?: string;
}

export interface Driver {
  /** Call a tool; throws if the result is an error. `opts.signal` aborts
   * the in-flight request client-side (an MCP cancellation), exactly as
   * a real host cancelling a call would. */
  callTool(name: string, args?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<ToolResult>;
  /** Call a tool with a progressToken, collecting progress notifications. */
  callToolWithProgress(
    name: string,
    args: Record<string, unknown>,
    onProgress: (info: ProgressInfo) => void
  ): Promise<ToolResult>;
  /** List the server's static MCP resources. */
  listResources(): Promise<ResourceInfo[]>;
  /** List the server's MCP resource templates. */
  listResourceTemplates(): Promise<ResourceTemplateInfo[]>;
  /** Read one MCP resource; resolves to its text contents joined. */
  readResource(uri: string): Promise<string>;
  /** Read a resource expected to fail; resolves to the error message. */
  readResourceExpectingError(uri: string): Promise<string>;
  /** List the server's MCP prompts. */
  listPrompts(): Promise<PromptInfo[]>;
  /** Render one MCP prompt with arguments. */
  getPrompt(name: string, args?: Record<string, string>): Promise<PromptResult>;
  /** Call a tool that returns JSON text and parse it. */
  callJson<T = Record<string, unknown>>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** Call a tool expected to fail; resolves to the error message. */
  callExpectingError(name: string, args?: Record<string, unknown>): Promise<string>;
  listToolNames(): Promise<string[]>;
  /** Tool name -> its MCP annotations. */
  listToolAnnotations(): Promise<Record<string, { readOnlyHint?: boolean; destructiveHint?: boolean }>>;
  /** The `instructions` string the server sent at initialize. */
  instructions(): string | undefined;
  close(): Promise<void>;
}

export async function connect(opts: { url: string; apiKey: string }): Promise<Driver> {
  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    requestInit: { headers: { "x-api-key": opts.apiKey } },
  });
  const client = new Client({ name: "mcp-browser-e2e", version: "0.0.1" });
  try {
    await client.connect(transport); // sends `initialize`, captures the session id internally
  } catch (err) {
    await transport.close().catch(() => {});
    throw err;
  }

  const callTool = async (
    name: string,
    args: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal }
  ): Promise<ToolResult> => {
    const result = (await client.callTool(
      { name, arguments: args },
      undefined,
      opts?.signal !== undefined ? { signal: opts.signal } : undefined
    )) as unknown as ToolResult;
    if (result.isError) {
      throw new Error(`tool "${name}" returned an error: ${JSON.stringify(result.content)}`);
    }
    return result;
  };

  const readResource = async (uri: string): Promise<string> => {
    const result = (await client.readResource({ uri })) as {
      contents: { type?: string; text?: string; uri?: string }[];
    };
    return result.contents.map((c) => c.text ?? "").join("\n");
  };

  return {
    callTool,
    async callToolWithProgress(name, args, onProgress) {
      const result = (await client.callTool({ name, arguments: args }, undefined, {
        onprogress: (info) => onProgress(info),
      })) as unknown as ToolResult;
      if (result.isError) {
        throw new Error(`tool "${name}" returned an error: ${JSON.stringify(result.content)}`);
      }
      return result;
    },
    async listResources(): Promise<ResourceInfo[]> {
      const result = (await client.listResources()) as { resources: ResourceInfo[] };
      return result.resources.map((r) => ({ ...r, uri: String(r.uri) }));
    },
    async listResourceTemplates(): Promise<ResourceTemplateInfo[]> {
      const result = (await client.listResourceTemplates()) as { resourceTemplates: ResourceTemplateInfo[] };
      return result.resourceTemplates.map((t) => ({ ...t, uriTemplate: String(t.uriTemplate) }));
    },
    readResource,
    async readResourceExpectingError(uri: string): Promise<string> {
      try {
        const text = await readResource(uri);
        throw new Error(`expected reading ${uri} to fail, got: ${text}`);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("expected reading")) throw err;
        return err instanceof Error ? err.message : String(err);
      }
    },
    async listPrompts(): Promise<PromptInfo[]> {
      return ((await client.listPrompts()) as { prompts: PromptInfo[] }).prompts;
    },
    async getPrompt(name: string, args: Record<string, string> = {}): Promise<PromptResult> {
      return (await client.getPrompt({ name, arguments: args })) as unknown as PromptResult;
    },
    async callJson<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      return JSON.parse((await callTool(name, args)).content[0]?.text ?? "null") as T;
    },
    async callExpectingError(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const result = (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
      if (!result.isError) throw new Error(`expected tool "${name}" to fail, got: ${JSON.stringify(result.content)}`);
      return result.content.map((c) => c.text ?? "").join("\n");
    },
    async listToolNames(): Promise<string[]> {
      return (await client.listTools()).tools.map((t) => t.name);
    },
    async listToolAnnotations() {
      const { tools } = await client.listTools();
      return Object.fromEntries(tools.map((t) => [t.name, t.annotations ?? {}]));
    },
    instructions: () => client.getInstructions(),
    async close(): Promise<void> {
      await client.close();
    },
  };
}
