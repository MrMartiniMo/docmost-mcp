// Unit tests for the Markdown <-> Docmost conversion and upload helpers.
// Run with: npm test (builds first, then uses Node's built-in test runner)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { markdownToProseMirror } from "../build/lib/markdown-to-prosemirror.js";
import { convertProseMirrorToMarkdown } from "../build/lib/markdown-converter.js";
import {
  buildEmbedNode,
  nodeToHtml,
  resolveDisplay,
} from "../build/lib/attachments.js";
import {
  describeUploadError,
  readUploadSource,
  UploadError,
} from "../build/lib/upload.js";

const doc = (...content) => ({ type: "doc", content });

test("GFM task lists become Docmost taskList/taskItem nodes", async () => {
  const json = await markdownToProseMirror("- [ ] open\n- [x] done\n");
  const list = json.content[0];
  assert.equal(list.type, "taskList");
  assert.deepEqual(
    list.content.map((item) => [item.type, item.attrs.checked]),
    [
      ["taskItem", false],
      ["taskItem", true],
    ],
  );
});

test("Markdown images become block images (Docmost has no inline images)", async () => {
  const json = await markdownToProseMirror("Text\n\n![alt](/api/files/1/a.png)\n");
  assert.deepEqual(
    json.content.map((n) => n.type),
    ["paragraph", "image"],
  );
});

test("attachment, pdf and uploaded image survive get_page -> update_page", async () => {
  const original = doc(
    { type: "paragraph", content: [{ type: "text", text: "Intro" }] },
    {
      type: "attachment",
      attrs: {
        url: "/api/files/a1/Report \"Q1\" & more.pdf",
        name: 'Report "Q1" & more.pdf',
        mime: "application/pdf",
        size: 1234,
        attachmentId: "a1",
      },
    },
    {
      type: "image",
      attrs: { src: "/api/files/i1/photo.png", alt: "photo", attachmentId: "i1", size: 99 },
    },
    {
      type: "pdf",
      attrs: { src: "/api/files/p1/doc.pdf", name: "doc.pdf", attachmentId: "p1", size: 5 },
    },
  );

  const markdown = convertProseMirrorToMarkdown(original);
  const roundTrip = await markdownToProseMirror(markdown);
  const byType = Object.fromEntries(roundTrip.content.map((n) => [n.type, n]));

  assert.deepEqual(
    roundTrip.content.map((n) => n.type),
    ["paragraph", "attachment", "image", "pdf"],
  );
  assert.equal(byType.attachment.attrs.name, 'Report "Q1" & more.pdf');
  assert.equal(byType.attachment.attrs.url, '/api/files/a1/Report "Q1" & more.pdf');
  assert.equal(byType.attachment.attrs.attachmentId, "a1");
  assert.equal(byType.attachment.attrs.mime, "application/pdf");
  assert.equal(String(byType.attachment.attrs.size), "1234");
  assert.equal(byType.image.attrs.attachmentId, "i1");
  assert.equal(byType.image.attrs.src, "/api/files/i1/photo.png");
  assert.equal(byType.pdf.attrs.src, "/api/files/p1/doc.pdf");
});

test("nodeToHtml escapes attribute values", () => {
  const html = nodeToHtml({
    type: "attachment",
    attrs: { name: '<b>"x"</b>', url: "/api/files/1/x", attachmentId: "1" },
  });
  assert.ok(!html.includes("<b>"));
  assert.ok(html.includes("&lt;b&gt;&quot;x&quot;&lt;/b&gt;"));
});

test("resolveDisplay picks image only for raster images", () => {
  assert.equal(resolveDisplay("auto", "image/png"), "image");
  assert.equal(resolveDisplay("auto", "image/jpeg"), "image");
  assert.equal(resolveDisplay("auto", "image/svg+xml"), "file");
  assert.equal(resolveDisplay("auto", "application/pdf"), "file");
  assert.equal(resolveDisplay("auto", undefined), "file");
  assert.equal(resolveDisplay("none", "image/png"), "none");
  assert.equal(resolveDisplay("file", "image/png"), "file");
});

test("buildEmbedNode uses the same path format as Docmost's editor", () => {
  const att = { id: "abc", fileName: "a b.pdf", fileSize: 10, mimeType: "application/pdf" };
  assert.deepEqual(buildEmbedNode(att, "file"), {
    type: "attachment",
    attrs: {
      url: "/api/files/abc/a b.pdf",
      name: "a b.pdf",
      mime: "application/pdf",
      size: 10,
      attachmentId: "abc",
    },
  });
  assert.equal(buildEmbedNode(att, "image").type, "image");
});

test("readUploadSource: Base64 input", async () => {
  const file = await readUploadSource(
    { contentBase64: Buffer.from("hello").toString("base64"), fileName: "../../etc/hi.txt" },
    { allowFilePath: false },
  );
  assert.equal(file.fileName, "hi.txt"); // path parts are stripped
  assert.equal(file.size, 5);
  assert.equal(file.data.toString(), "hello");

  const dataUrl = await readUploadSource(
    { contentBase64: "data:text/plain;base64,aGk=", fileName: "x.txt" },
    { allowFilePath: false },
  );
  assert.equal(dataUrl.data.toString(), "hi");
});

test("readUploadSource: clear errors for bad input", async () => {
  const opts = { allowFilePath: true };
  await assert.rejects(readUploadSource({}, opts), /filePath .* or contentBase64/);
  await assert.rejects(
    readUploadSource({ filePath: "/x", contentBase64: "aGk=" }, opts),
    /either filePath or contentBase64/,
  );
  await assert.rejects(readUploadSource({ contentBase64: "aGk=" }, opts), /fileName is required/);
  await assert.rejects(
    readUploadSource({ contentBase64: "not base64!", fileName: "a" }, opts),
    /not valid Base64/,
  );
  await assert.rejects(
    readUploadSource({ filePath: "/does/not/exist.pdf" }, opts),
    /File not found/,
  );
  await assert.rejects(readUploadSource({ filePath: tmpdir() }, opts), /Not a file/);
  await assert.rejects(
    readUploadSource({ filePath: "/etc/hostname" }, { allowFilePath: false }),
    /filePath is not available/,
  );
});

test("readUploadSource: MCP_UPLOAD_DIR limits file paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "docmost-mcp-test-"));
  const allowed = join(root, "allowed");
  mkdirSync(allowed);
  writeFileSync(join(allowed, "ok.txt"), "ok");
  writeFileSync(join(root, "secret.txt"), "secret");

  const ok = await readUploadSource(
    { filePath: join(allowed, "ok.txt") },
    { allowFilePath: true, uploadDir: allowed },
  );
  assert.equal(ok.size, 2);

  await assert.rejects(
    readUploadSource(
      { filePath: join(allowed, "..", "secret.txt") },
      { allowFilePath: true, uploadDir: allowed },
    ),
    /outside the allowed upload directory/,
  );
});

test("describeUploadError maps Docmost responses to clear messages", () => {
  const axiosError = (status, data) => ({
    isAxiosError: true,
    message: `Request failed with status code ${status}`,
    response: { status, data },
  });
  const cases = [
    [413, { message: "File too large. Exceeds the 50mb limit" }, /File too large \(2\.0 MB\).*50mb/],
    [404, { message: "Page not found" }, /Page not found: p1/],
    [403, { message: "Forbidden" }, /No permission/],
    [400, { message: "PageId is required" }, /HTTP 400.*PageId is required/],
  ];
  for (const [status, data, expected] of cases) {
    const error = describeUploadError(axiosError(status, data), "p1", 2 * 1024 * 1024);
    assert.ok(error instanceof UploadError);
    assert.match(error.message, expected);
  }
  const offline = describeUploadError(
    { isAxiosError: true, code: "ECONNREFUSED", message: "connect ECONNREFUSED" },
    "p1",
    1,
  );
  assert.match(offline.message, /Cannot reach Docmost: ECONNREFUSED/);
});
