import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { createHash, timingSafeEqual } from "crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface HttpServerOptions {
  host: string;
  port: number;
  /** URL path of the MCP endpoint, e.g. "/mcp" */
  path: string;
  /** Clients must send "Authorization: Bearer <authToken>". Unset = no auth. */
  authToken?: string;
  /** Largest accepted request body (Base64 uploads make requests big). */
  maxBodyBytes: number;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

function isAuthorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  // Compare hashes: constant time and independent of the token length
  return !!match && timingSafeEqual(sha256(match[1].trim()), sha256(token));
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

class BodyTooLargeError extends Error {}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Serve MCP over Streamable HTTP in stateless mode: every POST gets a fresh
 * MCP server and transport, so there are no sessions to keep or clean up.
 */
export function startHttpServer(
  createMcpServer: () => McpServer,
  options: HttpServerOptions,
): Promise<void> {
  const httpServer = createServer(async (req, res) => {
    const { pathname } = new URL(req.url || "/", "http://localhost");

    if (pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    if (pathname !== options.path) {
      sendJsonRpcError(res, 404, -32000, "Not found");
      return;
    }

    if (!isAuthorized(req, options.authToken)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }

    if (req.method !== "POST") {
      // Stateless server: no server-initiated streams, no sessions to delete
      res.setHeader("Allow", "POST");
      sendJsonRpcError(res, 405, -32000, "Method not allowed.");
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req, options.maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJsonRpcError(
          res,
          413,
          -32000,
          `Request too large (limit ${Math.round(options.maxBodyBytes / 1024 / 1024)} MB, see MCP_HTTP_MAX_BODY_MB)`,
        );
      } else {
        sendJsonRpcError(res, 400, -32700, "Parse error");
      }
      return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      console.error("Error handling MCP request:", error);
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => {
      console.error(
        `Docmost MCP server listening on http://${options.host}:${options.port}${options.path}` +
          (options.authToken ? " (token required)" : " (WARNING: no authentication)"),
      );
      resolve();
    });
  });
}
