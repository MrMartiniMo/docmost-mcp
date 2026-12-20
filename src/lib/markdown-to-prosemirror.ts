import { marked } from "marked";
import { generateJSON } from "@tiptap/html";
import { JSDOM } from "jsdom";
import { tiptapExtensions } from "./tiptap-extensions.js";

// Setup DOM environment for Tiptap HTML parsing in Node.js
if (typeof (globalThis as any).document === "undefined") {
  const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>");
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).Element = dom.window.Element;
  // Navigator is read-only in newer Node versions and already exists
}

/**
 * marked renders "- [ ] foo" as <li><input type="checkbox"> foo</li>.
 * Tiptap's TaskList/TaskItem expect data-type attributes, so rewrite them.
 */
export function convertTaskLists(html: string): string {
  const container = document.createElement("div");
  container.innerHTML = html;
  container.querySelectorAll("li").forEach((li: any) => {
    let cb: any = null;
    const first = li.firstElementChild;
    if (
      first &&
      first.tagName === "INPUT" &&
      first.getAttribute("type") === "checkbox"
    ) {
      cb = first;
    } else if (first && first.tagName === "P") {
      const inner = first.firstElementChild;
      if (
        inner &&
        inner.tagName === "INPUT" &&
        inner.getAttribute("type") === "checkbox"
      )
        cb = inner;
    }
    if (!cb) return;
    const checked = cb.hasAttribute("checked");
    const next = cb.nextSibling;
    cb.remove();
    if (next && next.nodeType === 3)
      next.textContent = next.textContent.replace(/^\s+/, "");
    li.setAttribute("data-type", "taskItem");
    li.setAttribute("data-checked", checked ? "true" : "false");
    const list = li.parentElement;
    if (list && list.tagName === "UL") list.setAttribute("data-type", "taskList");
  });
  return container.innerHTML;
}

/**
 * marked wraps a lone image in <p>. Docmost images are blocks, so the parser
 * would split the paragraph and leave an empty one behind: unwrap them.
 */
export function unwrapBlockMedia(html: string): string {
  const container = document.createElement("div");
  container.innerHTML = html;
  container.querySelectorAll("p").forEach((p: any) => {
    const children = Array.from(p.childNodes) as any[];
    const onlyMedia = children.every(
      (n) =>
        (n.nodeType === 3 && !n.textContent.trim()) ||
        (n.nodeType === 1 && (n.tagName === "IMG" || n.tagName === "VIDEO")),
    );
    if (onlyMedia && children.some((n) => n.nodeType === 1)) {
      p.replaceWith(...children.filter((n) => n.nodeType === 1));
    }
  });
  return container.innerHTML;
}

/**
 * Convert Markdown (with optional embedded HTML for Docmost blocks such as
 * file attachments) to ProseMirror JSON that matches Docmost's schema.
 */
export async function markdownToProseMirror(markdown: string): Promise<any> {
  const html = await marked.parse(markdown);
  return generateJSON(unwrapBlockMedia(convertTaskLists(html)), tiptapExtensions);
}
