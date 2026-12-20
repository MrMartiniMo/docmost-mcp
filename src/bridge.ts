#!/usr/bin/env node
/**
 * Local bridge for a Docmost MCP server that runs as an HTTP service.
 *
 * MCP clients such as Claude Desktop start this program (stdio). It forwards
 * every tool call to the remote server. For upload_attachment with a filePath
 * it reads the file from *this* computer and sends the bytes itself, so the AI
 * does not have to pass the file content through the chat.
 *
 * Needs no Docmost credentials: only MCP_REMOTE_URL and MCP_AUTH_TOKEN.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  McpError,
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { readUploadSource, UploadError } from "./lib/upload.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(
  readFileSync(join(__dirname, "../package.json"), "utf-8"),
).version;

const REMOTE_URL = process.env.MCP_REMOTE_URL;
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN?.trim();
// Optional: only allow uploads from this local folder
const UPLOAD_DIR = process.env.MCP_UPLOAD_DIR || undefined;
// Uploads of big files over a slow link can take a while
const UPLOAD_TIMEOUT_MS = Number(process.env.MCP_UPLOAD_TIMEOUT_S || 300) * 1000;

if (!REMOTE_URL || !AUTH_TOKEN) {
  console.error(
    "Error: MCP_REMOTE_URL (e.g. http://your-server:3100/mcp) and MCP_AUTH_TOKEN are required.",
  );
  process.exit(1);
}

const errorResult = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

// --- connection to the remote server (lazy, reconnects after errors) ---

let remote: Client | null = null;
let connecting: Promise<Client> | null = null;

async function getRemote(): Promise<Client> {
  if (remote) return remote;
  if (!connecting) {
    connecting = (async () => {
      const client = new Client({ name: "docmost-mcp-bridge", version: VERSION });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(REMOTE_URL!), {
          requestInit: { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } },
        }),
      );
      remote = client;
      return client;
    })().finally(() => {
      connecting = null;
    });
  }
  return connecting;
}

const unreachable = (error: any) => {
  const reason = String(error?.message || error);
  const hint = /401|Unauthorized/i.test(reason) ? " Check MCP_AUTH_TOKEN." : "";
  return new Error(`Cannot reach the Docmost MCP server at ${REMOTE_URL}: ${reason}.${hint}`);
};

/**
 * Run a request on the remote server. No automatic retry: the server may have
 * processed the request already (e.g. created a page). The remote server is
 * stateless, so the next call simply connects again.
 */
async function withRemote<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  let client: Client;
  try {
    client = await getRemote();
  } catch (error) {
    throw unreachable(error);
  }
  try {
    return await fn(client);
  } catch (error) {
    if (error instanceof McpError) throw error; // the server answered with an error
    remote?.close().catch(() => {});
    remote = null;
    throw unreachable(error);
  }
}

// --- upload_attachment: read local files here ---

const LOCAL_FILE_PATH_DESCRIPTION =
  "Path of a file on the user's computer (~ allowed), e.g. ~/Pictures/photo.png. " +
  "Preferred for existing files: the bridge reads and sends the file, any size up to the Docmost limit.";
const BASE64_DESCRIPTION =
  "File content as Base64 (or data URL). Requires fileName. Only for small files you created yourself " +
  "(e.g. a generated SVG or CSV); never re-encode existing files, use filePath instead.";

/** Point the upload tool's description at local files. */
function adaptTool(tool: Tool): Tool {
  if (tool.name !== "upload_attachment") return tool;
  const properties: Record<string, any> = { ...(tool.inputSchema.properties || {}) };
  if (properties.filePath) {
    properties.filePath = { ...properties.filePath, description: LOCAL_FILE_PATH_DESCRIPTION };
  }
  if (properties.contentBase64) {
    properties.contentBase64 = { ...properties.contentBase64, description: BASE64_DESCRIPTION };
  }
  return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
}

async function callUpload(args: Record<string, any>): Promise<CallToolResult> {
  if (typeof args.filePath !== "string" || !args.filePath) {
    return forward("upload_attachment", args);
  }
  let file;
  try {
    file = await readUploadSource(
      { filePath: args.filePath, contentBase64: args.contentBase64, fileName: args.fileName },
      { allowFilePath: true, uploadDir: UPLOAD_DIR },
    );
  } catch (error: any) {
    if (error instanceof UploadError) return errorResult(error.message);
    throw error;
  }
  const data = typeof file.data === "function" ? await readStream(file.data()) : file.data;
  const { filePath, ...rest } = args;
  return forward(
    "upload_attachment",
    { ...rest, contentBase64: data.toString("base64"), fileName: file.fileName },
    UPLOAD_TIMEOUT_MS,
  );
}

async function readStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function forward(
  name: string,
  args: Record<string, any> | undefined,
  timeout?: number,
): Promise<CallToolResult> {
  return withRemote(
    (client) =>
      client.callTool({ name, arguments: args }, undefined, timeout ? { timeout } : undefined) as Promise<CallToolResult>,
  );
}

// --- local stdio server ---

const server = new Server(
  { name: "docmost-mcp", version: VERSION },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const { tools } = await withRemote((client) => client.listTools());
  return { tools: tools.map(adaptTool) };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    if (name === "upload_attachment") return await callUpload(args);
    return await forward(name, args);
  } catch (error: any) {
    return errorResult(error?.message || String(error));
  }
});

server
  .connect(new StdioServerTransport())
  .then(() => console.error(`Docmost MCP bridge started, forwarding to ${REMOTE_URL}`))
  .catch((error) => {
    console.error("Fatal error running bridge:", error);
    process.exit(1);
  });
