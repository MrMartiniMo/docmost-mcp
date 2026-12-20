import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import FormData from "form-data";
import axios, { AxiosInstance } from "axios";
import { z } from "zod";
import {
  filterWorkspace,
  filterSpace,
  filterGroup,
  filterPage,
  filterSearchResult,
} from "./lib/filters.js";
import { convertProseMirrorToMarkdown } from "./lib/markdown-converter.js";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import {
  appendNodesToPage,
  updatePageContentRealtime,
} from "./lib/collaboration.js";
import { getCollabToken, performLogin } from "./lib/auth-utils.js";
import {
  buildEmbedNode,
  nodeToHtml,
  resolveDisplay,
  type DisplayMode,
} from "./lib/attachments.js";
import {
  describeUploadError,
  readUploadSource,
  type UploadSource,
} from "./lib/upload.js";
import { startHttpServer } from "./lib/http-server.js";

// Read version from package.json
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(
  readFileSync(join(__dirname, "../package.json"), "utf-8"),
);
const VERSION = packageJson.version;

const API_URL = process.env.DOCMOST_API_URL?.replace(/\/+$/, "");
const EMAIL = process.env.DOCMOST_EMAIL;
const PASSWORD = process.env.DOCMOST_PASSWORD;
// "stdio" (default, started by the MCP client) or "http" (long-running service)
const TRANSPORT = (process.env.MCP_TRANSPORT || "stdio").toLowerCase();
// Optional: only allow uploads by file path from this directory
const UPLOAD_DIR = process.env.MCP_UPLOAD_DIR || undefined;

if (!API_URL || !EMAIL || !PASSWORD) {
  console.error(
    "Error: DOCMOST_API_URL, DOCMOST_EMAIL, and DOCMOST_PASSWORD environment variables are required.",
  );
  process.exit(1);
}

class DocmostClient {
  private client: AxiosInstance;
  private token: string | null = null;
  private loginPromise: Promise<void> | null = null;

  constructor(baseURL: string) {
    this.client = axios.create({
      baseURL,
      headers: {
        "Content-Type": "application/json",
      },
    });

    // The session token expires after a while. A long-running server (HTTP
    // mode) would then fail forever, so log in again once and retry.
    this.client.interceptors.response.use(undefined, async (error) => {
      const config = error.config;
      if (error.response?.status === 401 && config && !config._retried) {
        config._retried = true;
        await this.login(true);
        config.headers["Authorization"] = `Bearer ${this.token}`;
        return this.client.request(config);
      }
      throw error;
    });
  }

  async login(force = false) {
    if (!EMAIL || !PASSWORD) {
      throw new Error("Missing Credentials (DOCMOST_EMAIL, DOCMOST_PASSWORD)");
    }
    if (force) this.token = null;
    // Several tool calls may arrive at once: share one login request
    if (!this.loginPromise) {
      const baseURL = this.client.defaults.baseURL || "";
      this.loginPromise = performLogin(baseURL, EMAIL, PASSWORD)
        .then((token) => {
          this.token = token;
          this.client.defaults.headers.common["Authorization"] =
            `Bearer ${token}`;
        })
        .finally(() => {
          this.loginPromise = null;
        });
    }
    await this.loginPromise;
  }

  async ensureAuthenticated() {
    if (!this.token) {
      await this.login();
    }
  }

  /** Run a request that bypasses this.client; log in again once on 401. */
  private async withReauth<T>(request: () => Promise<T>): Promise<T> {
    await this.ensureAuthenticated();
    try {
      return await request();
    } catch (error: any) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : error?.status;
      if (status === 401) {
        await this.login(true);
        return request();
      }
      throw error;
    }
  }

  /**
   * Generic pagination handler for Docmost API endpoints
   * @param endpoint - The API endpoint path (e.g., "/spaces", "/pages/recent")
   * @param basePayload - Base payload object to send with each request
   * @param limit - Items per page (min: 1, max: 100, default: 100)
   * @returns All items collected from all pages
   */
  async paginateAll<T = any>(
    endpoint: string,
    basePayload: Record<string, any> = {},
    limit: number = 100,
  ): Promise<T[]> {
    await this.ensureAuthenticated();

    // Clamp limit between 1 and 100
    const clampedLimit = Math.max(1, Math.min(100, limit));

    let page = 1;
    let allItems: T[] = [];
    let hasNextPage = true;

    while (hasNextPage) {
      const response = await this.client.post(endpoint, {
        ...basePayload,
        limit: clampedLimit,
        page,
      });

      const data = response.data;

      // Handle both direct data.items and data.data.items structures
      const items = data.data?.items || data.items || [];
      const meta = data.data?.meta || data.meta;

      allItems = allItems.concat(items);
      hasNextPage = meta?.hasNextPage || false;
      page++;
    }

    return allItems;
  }

  async getWorkspace() {
    await this.ensureAuthenticated();
    const response = await this.client.post("/workspace/info", {});
    return {
      data: filterWorkspace(response.data.data),
      success: response.data.success,
    };
  }

  async getSpaces() {
    const spaces = await this.paginateAll("/spaces", {});
    return spaces.map((space) => filterSpace(space));
  }

  async getGroups() {
    const groups = await this.paginateAll("/groups", {});
    return groups.map((group) => filterGroup(group));
  }

  async listPages(spaceId?: string) {
    const payload = spaceId ? { spaceId } : {};
    const pages = await this.paginateAll("/pages/recent", payload);
    return pages.map((page) => filterPage(page));
  }

  async listSidebarPages(spaceId: string, pageId: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/pages/sidebar-pages", {
      spaceId,
      pageId,
      page: 1,
    });
    return response.data?.data?.items || [];
  }

  async getPage(pageId: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/pages/info", { pageId });
    const resultData = response.data.data; // Assuming data is nested under 'data'

    let content = resultData.content
      ? convertProseMirrorToMarkdown(resultData.content)
      : ""; // Default to empty string

    // Always fetch subpages to provide context to the agent
    let subpages: any[] = [];

    try {
      subpages = await this.listSidebarPages(resultData.spaceId, pageId);
    } catch (e: any) {
      console.warn("Failed to fetch subpages:", e);
    }

    // Resolve subpages if the placeholder exists
    if (content && content.includes("{{SUBPAGES}}")) {
      if (subpages && subpages.length > 0) {
        const list = subpages
          .map((p: any) => `- [${p.title}](page:${p.id})`)
          .join("\n");
        content = content.replace("{{SUBPAGES}}", `### Subpages\n${list}`);
      } else {
        content = content.replace("{{SUBPAGES}}", "");
      }
    }

    return {
      data: filterPage(resultData, content, subpages),
      success: response.data.success,
    };
  }

  /**
   * Create a new page with title and content.
   *
   * Note: As long as Docmost doesn't provide a /pages/create endpoint that allows
   * setting content directly, we must use the /pages/import workaround to create
   * pages with initial content. This method:
   * 1. Creates the page via /pages/import (which supports content)
   * 2. Moves it to the correct parent if specified
   */
  async createPage(
    title: string,
    content: string,
    spaceId: string,
    parentPageId?: string,
  ) {
    await this.ensureAuthenticated();

    if (parentPageId) {
      try {
        await this.getPage(parentPageId);
      } catch (e) {
        throw new Error(`Parent page with ID ${parentPageId} not found.`);
      }
    }

    // 1. Create content via Import (using multipart/form-data)
    const fileContent = Buffer.from(content, "utf-8");

    // Use raw axios call for FormData handling (form is rebuilt on retry)
    const response = await this.withReauth(() => {
      const form = new FormData();
      form.append("spaceId", spaceId);
      form.append("file", fileContent, {
        filename: `${title || "import"}.md`,
        contentType: "text/markdown",
      });
      return axios.post(`${API_URL}/pages/import`, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${this.token}` },
      });
    });
    const newPageId = response.data.data.id;

    // 2. Move to parent if needed
    if (parentPageId) {
      await this.movePage(newPageId, parentPageId);
    }

    // Return the final page object
    return this.getPage(newPageId);
  }

  /**
   * Update a page's content and optionally its title.
   * Leverages WebSocket collaboration to update content without changing Page ID.
   */
  async updatePage(pageId: string, content: string, title?: string) {
    await this.ensureAuthenticated();

    // 1. Update Title via REST API if provided
    if (title) {
      await this.client.post("/pages/update", { pageId, title });
    }

    // 2. Update Content via WebSocket
    let collabToken = "";
    try {
      const baseURL = this.client.defaults.baseURL || "";
      collabToken = await this.getCollabToken();
      await updatePageContentRealtime(pageId, content, collabToken, baseURL);
    } catch (error: any) {
      console.error(
        "Failed to update page content via realtime collaboration:",
        error,
      );
      const tokenPreview = collabToken
        ? collabToken.substring(0, 15) + "..."
        : "null";
      throw new Error(
        `Failed to update page content: ${error.message} (Token: ${tokenPreview})`,
      );
    }

    return {
      success: true,
      modified: true,
      message: "Page updated successfully.",
      pageId: pageId,
    };
  }

  async search(query: string, spaceId?: string) {
    await this.ensureAuthenticated();
    const response = await this.client.post("/search", {
      query,
      spaceId,
    });

    // Docmost returns either an array or { items: [...] }
    const raw = response.data?.data;
    const items = Array.isArray(raw) ? raw : raw?.items || [];
    const filteredItems = items.map((item: any) => filterSearchResult(item));

    return {
      items: filteredItems,
      success: response.data?.success || false,
    };
  }

  /** Short-lived token for the collaboration WebSocket. */
  async getCollabToken(): Promise<string> {
    const baseURL = this.client.defaults.baseURL || "";
    return this.withReauth(() => getCollabToken(baseURL, this.token!));
  }

  /**
   * Upload a file as attachment to a page (POST /files/upload, the endpoint
   * Docmost's editor uses) and optionally show it at the end of the page.
   */
  async uploadAttachment(
    pageId: string,
    source: UploadSource,
    display: DisplayMode = "auto",
  ) {
    const file = await readUploadSource(source, {
      uploadDir: UPLOAD_DIR,
      allowFilePath: TRANSPORT !== "http" || !!UPLOAD_DIR,
    });

    let response;
    try {
      response = await this.withReauth(() => {
        const form = new FormData();
        // Docmost reads fields that come before the file only
        form.append("pageId", pageId);
        const content =
          typeof file.data === "function" ? file.data() : file.data;
        form.append("file", content, {
          filename: file.fileName,
          knownLength: file.size,
        });
        return axios.post(`${API_URL}/files/upload`, form, {
          headers: {
            ...form.getHeaders(),
            Authorization: `Bearer ${this.token}`,
          },
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
        });
      });
    } catch (error) {
      throw describeUploadError(error, pageId, file.size);
    }

    // Docmost returns the attachment record directly (older versions may wrap it)
    const att = response.data?.data?.id ? response.data.data : response.data;
    const uploaded = {
      id: att.id as string,
      fileName: (att.fileName as string) || file.fileName,
      fileSize: (att.fileSize as number) ?? file.size,
      mimeType: att.mimeType as string | undefined,
    };
    const path = `/api/files/${uploaded.id}/${uploaded.fileName}`;
    // Newer Docmost versions return an absolute URL based on APP_URL
    const url =
      att.url ||
      `${API_URL}/files/${uploaded.id}/${encodeURIComponent(uploaded.fileName)}`;

    const shownAs = resolveDisplay(display, uploaded.mimeType);
    const embedNode = buildEmbedNode(
      uploaded,
      shownAs === "image" ? "image" : "file",
    );

    let warning: string | undefined;
    if (shownAs !== "none") {
      try {
        const collabToken = await this.getCollabToken();
        await appendNodesToPage(pageId, [embedNode], collabToken, API_URL!);
      } catch (error: any) {
        warning = `The file was uploaded, but adding it to the page failed: ${error.message}. Use the "html" value with update_page to show it.`;
      }
    }

    return {
      ...uploaded,
      pageId,
      url,
      path,
      shownOnPage: shownAs === "none" || warning ? null : shownAs,
      // Put this line into update_page content to show the file elsewhere
      html: nodeToHtml(embedNode),
      ...(warning && { warning }),
    };
  }

  async movePage(
    pageId: string,
    parentPageId: string | null,
    position?: string,
  ) {
    await this.ensureAuthenticated();
    // Docmost requires position >= 5 chars.
    const validPosition = position || "a00000";

    return this.client
      .post("/pages/move", {
        pageId,
        parentPageId,
        position: validPosition,
      })
      .then((res) => res.data);
  }

  async deletePage(pageId: string) {
    await this.ensureAuthenticated();
    return this.client
      .post("/pages/delete", { pageId })
      .then((res) => res.data);
  }

  async deletePages(pageIds: string[]) {
    await this.ensureAuthenticated();
    const promises = pageIds.map((id) =>
      this.client
        .post("/pages/delete", { pageId: id })
        .then(() => ({ id, success: true }))
        .catch((err: any) => ({ id, success: false, error: err.message })),
    );
    return Promise.all(promises);
  }
}

const docmostClient = new DocmostClient(API_URL);

// Helper to format JSON responses
const jsonContent = (data: any) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

// --- Modern McpServer Implementation ---

/**
 * Create an MCP server with all tools. stdio mode uses one instance;
 * HTTP mode creates one per request.
 */
function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "docmost-mcp",
    version: VERSION,
  });

  // Tool: list_workspaces
  server.registerTool(
    "get_workspace",
    {
      description: "Get the current Docmost workspace",
    },
    async () => {
      const workspace = await docmostClient.getWorkspace();
      return jsonContent(workspace);
    },
  );

  // Tool: list_spaces
  server.registerTool(
    "list_spaces",
    {
      description: "List all available spaces in Docmost",
    },
    async () => {
      const spaces = await docmostClient.getSpaces();
      return jsonContent(spaces);
    },
  );

  // Tool: list_groups
  server.registerTool(
    "list_groups",
    {
      description: "List all available groups in Docmost",
    },
    async () => {
      const groups = await docmostClient.getGroups();
      return jsonContent(groups);
    },
  );

  // Tool: list_pages
  server.registerTool(
    "list_pages",
    {
      description: "List pages in a space ordered by updatedAt (descending).",
      inputSchema: {
        spaceId: z.string().optional(),
      },
    },
    async ({ spaceId }) => {
      const result = await docmostClient.listPages(spaceId);
      return jsonContent(result);
    },
  );

  // Tool: get_page
  server.registerTool(
    "get_page",
    {
      description: "Get details and content of a specific page by ID",
      inputSchema: {
        pageId: z.string(),
      },
    },
    async ({ pageId }) => {
      const page = await docmostClient.getPage(pageId);
      return jsonContent(page);
    },
  );

  // Tool: create_page (Smart)
  server.registerTool(
    "create_page",
    {
      description:
        "Create a new page with content (automatically moves it to the correct hierarchy).",
      inputSchema: {
        title: z.string().describe("Title of the page"),
        content: z.string().describe("Markdown content"),
        spaceId: z.string(),
        parentPageId: z
          .string()
          .optional()
          .describe("Optional parent page ID to nest under"),
      },
    },
    async ({ title, content, spaceId, parentPageId }) => {
      const result = await docmostClient.createPage(
        title,
        content,
        spaceId,
        parentPageId,
      );
      return jsonContent(result);
    },
  );

  // Tool: update_page (Safe)
  server.registerTool(
    "update_page",
    {
      description:
        "Update a page's content and/or title via realtime collaboration (preserves Page ID and history). " +
        "The content replaces the whole page: start from get_page and keep its HTML lines for files and images " +
        '(<div data-type="attachment" ...>, <img ... data-attachment-id=...>) so they stay on the page.',
      inputSchema: {
        pageId: z.string().describe("ID of the page to update"),
        content: z.string().describe("New Markdown content"),
        title: z.string().optional().describe("Optional new title"),
      },
    },
    async ({ pageId, content, title }) => {
      const result = await docmostClient.updatePage(pageId, content, title);
      return jsonContent(result);
    },
  );

  // Tool: move_page
  server.registerTool(
    "move_page",
    {
      description:
        "Move a page to a new parent (nesting) or root. Essential for organizing pages created via 'import_page'.",
      inputSchema: {
        pageId: z.string(),
        parentPageId: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Target parent page ID. Pass 'null' or empty string to move to root.",
          ),
        position: z
          .string()
          .optional()
          .describe(
            "Optional position string (5-12 chars). Defaults to 'a00000' (end) if omitted.",
          ),
      },
    },
    async ({ pageId, parentPageId, position }) => {
      // Ensure parentPageId is null if string "null" or empty is passed, or undefined
      // Note: Zod handles type checking, but we double check for empty strings just in case
      const finalParentId =
        parentPageId === "" || parentPageId === "null" ? null : parentPageId;

      await docmostClient.movePage(pageId, finalParentId || null, position);
      return {
        content: [
          {
            type: "text",
            text: `Successfully moved page ${pageId} to parent ${finalParentId || "root"}`,
          },
        ],
      };
    },
  );

  // Tool: delete_page
  server.registerTool(
    "delete_page",
    {
      description: "Delete a single page by ID.",
      inputSchema: {
        pageId: z.string(),
      },
    },
    async ({ pageId }) => {
      await docmostClient.deletePage(pageId);
      return {
        content: [{ type: "text", text: `Successfully deleted page ${pageId}` }],
      };
    },
  );

  // Tool: delete_pages
  server.registerTool(
    "delete_pages",
    {
      description: "Delete multiple pages at once. Useful for cleanup.",
      inputSchema: {
        pageIds: z.array(z.string()),
      },
    },
    async ({ pageIds }) => {
      const results = await docmostClient.deletePages(pageIds);
      return jsonContent(results);
    },
  );

  // Tool: upload_attachment
  server.registerTool(
    "upload_attachment",
    {
      description:
        "Upload a file (image, PDF, office document, ...) as attachment to a page. " +
        "By default the file is appended to the end of the page (images as image, other files as file card) " +
        "without changing the rest of the page. " +
        "Send the file as contentBase64 + fileName, or as filePath if the server runs on the same machine as the file. " +
        "Returns the attachment id, a download URL and an 'html' line that shows the file when placed in update_page content.",
      inputSchema: {
        pageId: z.string().describe("ID of the page the file belongs to"),
        filePath: z
          .string()
          .optional()
          .describe(
            "Path of a file on the machine where this MCP server runs (~ allowed). Over HTTP only available through the local bridge (docmost-mcp-bridge) or with MCP_UPLOAD_DIR.",
          ),
        contentBase64: z
          .string()
          .optional()
          .describe(
          "File content as Base64 (or data URL). Requires fileName. Only for small files you created yourself " +
            "(e.g. a generated SVG or CSV, up to about 100 KB); never re-encode existing files, use filePath instead.",
        ),
        fileName: z
          .string()
          .optional()
          .describe("File name to store, e.g. 'report.pdf'. Defaults to the name in filePath."),
        display: z
          .enum(["auto", "image", "file", "none"])
          .optional()
          .describe(
            "How to show the file at the end of the page: auto (default: image for PNG/JPEG/GIF/WebP, file card otherwise), image, file, or none (upload only).",
          ),
      },
    },
    async ({ pageId, filePath, contentBase64, fileName, display }) => {
      const result = await docmostClient.uploadAttachment(
        pageId,
        { filePath, contentBase64, fileName },
        display ?? "auto",
      );
      return jsonContent(result);
    },
  );

  // Tool: search
  server.registerTool(
    "search",
    {
      description: "Search for pages and content.",
      inputSchema: {
        query: z.string().describe("Search query"),
        spaceId: z.string().optional().describe("Optional space ID to filter by"),
      },
    },
    async ({ query, spaceId }) => {
      const result = await docmostClient.search(query, spaceId);
      return jsonContent(result);
    },
  );

  return server;
}

async function run() {
  if (TRANSPORT === "http") {
    const authToken = process.env.MCP_AUTH_TOKEN?.trim() || undefined;
    if (!authToken && process.env.MCP_ALLOW_NO_AUTH !== "true") {
      console.error(
        "Error: MCP_AUTH_TOKEN is required in HTTP mode (anyone who reaches the port could edit your wiki). " +
          "Generate one with: openssl rand -hex 32",
      );
      process.exit(1);
    }
    await startHttpServer(createMcpServer, {
      host: process.env.MCP_HTTP_HOST || "127.0.0.1",
      port: Number(process.env.MCP_HTTP_PORT || 3100),
      path: process.env.MCP_HTTP_PATH || "/mcp",
      authToken,
      maxBodyBytes: Number(process.env.MCP_HTTP_MAX_BODY_MB || 70) * 1024 * 1024,
    });
    return;
  }

  if (TRANSPORT !== "stdio") {
    console.error(`Error: MCP_TRANSPORT must be "stdio" or "http", got "${TRANSPORT}".`);
    process.exit(1);
  }
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

run().catch((error) => {
  console.error("Fatal error running server:", error);
  process.exit(1);
});
