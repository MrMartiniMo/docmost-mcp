// End-to-end test against a throwaway Docmost in Docker.
//
//   docker compose -f test/docker-compose.yml up -d
//   npm run test:integration
//   docker compose -f test/docker-compose.yml down
//
// Talks to the MCP server over the real protocol (stdio and HTTP).
// Never run this against a real wiki: it creates a workspace user and pages.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.TEST_DOCMOST_URL || "http://localhost:3999";
const API_URL = `${BASE}/api`;
const EMAIL = "mcp-test@example.com";
const PASSWORD = "mcp-test-password-123";
const HTTP_PORT = 3199;
const HTTP_TOKEN = "integration-test-token-0123456789";

const env = {
  ...process.env,
  DOCMOST_API_URL: API_URL,
  DOCMOST_EMAIL: EMAIL,
  DOCMOST_PASSWORD: PASSWORD,
};

// 1x1 PNG
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let client;
let spaceId;
let pageId;
const tmp = mkdtempSync(join(tmpdir(), "docmost-mcp-it-"));

async function call(name, args = {}, c = client) {
  const result = await c.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) return { error: text };
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Docmost saves collaborative edits with a short delay: poll get_page. */
async function waitForContent(predicate, timeoutMs = 30000) {
  const start = Date.now();
  let page;
  while (Date.now() - start < timeoutMs) {
    page = await call("get_page", { pageId });
    if (predicate(page.data.content || "")) return page.data.content;
    await sleep(1000);
  }
  assert.fail(`timeout waiting for page content, last content:\n${page?.data?.content}`);
}

before(async () => {
  // Create workspace + admin on a fresh instance (fails harmlessly if done before)
  await fetch(`${API_URL}/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspaceName: "MCP Test",
      name: "MCP Test",
      email: EMAIL,
      password: PASSWORD,
    }),
  });

  client = new Client({ name: "integration-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, "build/index.js")],
      env,
      stderr: "ignore",
    }),
  );

  const spaces = await call("list_spaces");
  spaceId = spaces[0].id;
  const page = await call("create_page", {
    title: "MCP upload test",
    content: "Intro text\n\n- [ ] open task\n- [x] done task\n",
    spaceId,
  });
  pageId = page.data.id;
});

after(async () => {
  if (pageId) await call("delete_page", { pageId });
  await client?.close();
});

test("upload_attachment lists the new tool with its inputs", async () => {
  const { tools } = await client.listTools();
  const upload = tools.find((t) => t.name === "upload_attachment");
  assert.ok(upload);
  assert.deepEqual(
    Object.keys(upload.inputSchema.properties).sort(),
    ["contentBase64", "display", "fileName", "filePath", "pageId"],
  );
});

let imageId;
let pdfId;

test("upload an image as Base64: shown as image at the end of the page", async () => {
  const result = await call("upload_attachment", {
    pageId,
    contentBase64: PNG_BASE64,
    fileName: "pixel.png",
  });
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.fileName, "pixel.png");
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.shownOnPage, "image");
  assert.match(result.url, new RegExp(`/api/files/${result.id}/pixel.png$`));
  imageId = result.id;

  // The file can be downloaded again
  const login = await fetch(`${API_URL}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const cookie = login.headers
    .getSetCookie()
    .find((c) => c.startsWith("authToken="))
    .split(";")[0];
  const download = await fetch(result.url, { headers: { cookie } });
  assert.equal(download.status, 200);
  assert.deepEqual(
    Buffer.from(await download.arrayBuffer()),
    Buffer.from(PNG_BASE64, "base64"),
  );
});

test("upload a PDF by file path: shown as file card", async () => {
  const pdfPath = join(tmp, "report.pdf");
  writeFileSync(pdfPath, "%PDF-1.4\n%test\n");
  const result = await call("upload_attachment", { pageId, filePath: pdfPath });
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.fileName, "report.pdf");
  assert.equal(result.shownOnPage, "file");
  assert.match(result.html, /^<div data-type="attachment" /);
  pdfId = result.id;
});

test("display=none only uploads", async () => {
  const result = await call("upload_attachment", {
    pageId,
    contentBase64: Buffer.from("just data").toString("base64"),
    fileName: "data.txt",
    display: "none",
  });
  assert.equal(result.shownOnPage, null);
  assert.match(result.html, /data-attachment-name="data.txt"/);
});

test("get_page shows the files and keeps the rest of the page", async () => {
  const content = await waitForContent(
    (c) => c.includes(imageId) && c.includes(pdfId),
  );
  assert.match(content, /Intro text/);
  assert.match(content, /- \[ \] open task/);
  assert.match(content, /- \[x\] done task/);
  assert.match(content, new RegExp(`<img [^>]*data-attachment-id="${imageId}"`));
  assert.match(
    content,
    new RegExp(`<div data-type="attachment" [^>]*data-attachment-name="report.pdf"[^>]*data-attachment-id="${pdfId}"`),
  );
  assert.ok(!content.includes("data.txt"), "display=none must not change the page");
});

test("update_page with get_page content keeps attachments and task lists", async () => {
  const before = (await call("get_page", { pageId })).data.content;
  const result = await call("update_page", {
    pageId,
    content: `${before}\n\nAdded by update_page`,
  });
  assert.equal(result.success, true, JSON.stringify(result));

  const after = await waitForContent((c) => c.includes("Added by update_page"));
  assert.match(after, new RegExp(`data-attachment-id="${imageId}"`));
  assert.match(after, new RegExp(`data-attachment-id="${pdfId}"`));
  assert.match(after, /- \[x\] done task/);
});

test("clear errors: unknown page, missing file, file too large", async () => {
  const unknownPage = await call("upload_attachment", {
    pageId: "019b0000-0000-7000-8000-000000000000",
    contentBase64: PNG_BASE64,
    fileName: "x.png",
  });
  assert.match(unknownPage.error, /Page not found/);

  const missing = await call("upload_attachment", {
    pageId,
    filePath: join(tmp, "nope.pdf"),
  });
  assert.match(missing.error, /File not found/);

  // test instance has FILE_UPLOAD_SIZE_LIMIT=1mb
  const big = await call("upload_attachment", {
    pageId,
    contentBase64: Buffer.alloc(2 * 1024 * 1024, 1).toString("base64"),
    fileName: "big.bin",
  });
  assert.match(big.error, /File too large \(2\.0 MB\)/);
});

test("HTTP mode: token required, Base64 upload works, filePath disabled", async () => {
  const server = spawn(process.execPath, [join(ROOT, "build/index.js")], {
    env: {
      ...env,
      MCP_TRANSPORT: "http",
      MCP_HTTP_PORT: String(HTTP_PORT),
      MCP_AUTH_TOKEN: HTTP_TOKEN,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      server.stderr.on("data", (d) => String(d).includes("listening") && resolve());
      server.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
    });

    const url = `http://127.0.0.1:${HTTP_PORT}/mcp`;
    const health = await fetch(`http://127.0.0.1:${HTTP_PORT}/health`);
    assert.equal(health.status, 200);

    const noToken = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(noToken.status, 401);

    const httpClient = new Client({ name: "integration-test-http", version: "1.0.0" });
    await httpClient.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${HTTP_TOKEN}` } },
      }),
    );
    const upload = await call(
      "upload_attachment",
      { pageId, contentBase64: PNG_BASE64, fileName: "via-http.png", display: "none" },
      httpClient,
    );
    assert.equal(upload.fileName, "via-http.png");

    const byPath = await call(
      "upload_attachment",
      { pageId, filePath: "/etc/hostname" },
      httpClient,
    );
    assert.match(byPath.error, /filePath is disabled/);
    await httpClient.close();
  } finally {
    server.kill();
  }
});

test("HTTP mode refuses to start without a token", async () => {
  const server = spawn(process.execPath, [join(ROOT, "build/index.js")], {
    env: { ...env, MCP_TRANSPORT: "http", MCP_HTTP_PORT: String(HTTP_PORT + 1) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  server.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((resolve) => server.on("exit", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /MCP_AUTH_TOKEN is required/);
});
