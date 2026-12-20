import type { AtomNode } from "./collaboration.js";

/** How an uploaded file is shown on the page. */
export type DisplayMode = "auto" | "file" | "image" | "none";

export interface UploadedAttachment {
  id: string;
  fileName: string;
  fileSize?: number;
  mimeType?: string;
}

const INLINE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/**
 * The path Docmost's own editor stores in pages for uploaded files.
 * It is relative, so it keeps working if the wiki's domain changes.
 */
export function attachmentPath(att: UploadedAttachment): string {
  return `/api/files/${att.id}/${att.fileName}`;
}

/** Decide which node type a file gets on the page. */
export function resolveDisplay(
  display: DisplayMode,
  mimeType: string | undefined,
): "file" | "image" | "none" {
  if (display !== "auto") return display;
  // Common raster formats are shown as images; everything else (PDF, SVG,
  // office files, ...) as a file card with a download link.
  return mimeType && INLINE_IMAGE_TYPES.includes(mimeType) ? "image" : "file";
}

/** Build the Docmost node that shows an uploaded attachment on a page. */
export function buildEmbedNode(
  att: UploadedAttachment,
  display: "file" | "image",
): AtomNode {
  const path = attachmentPath(att);
  if (display === "image") {
    return {
      type: "image",
      attrs: {
        src: path,
        alt: att.fileName,
        attachmentId: att.id,
        size: att.fileSize,
      },
    };
  }
  return {
    type: "attachment",
    attrs: {
      url: path,
      name: att.fileName,
      mime: att.mimeType,
      size: att.fileSize,
      attachmentId: att.id,
    },
  };
}

// node attribute -> HTML attribute, per node type (matches tiptap-extensions.ts)
const HTML_ATTRS: Record<string, { tag: string; attrs: Record<string, string> }> = {
  attachment: {
    tag: 'div data-type="attachment"',
    attrs: {
      url: "data-attachment-url",
      name: "data-attachment-name",
      mime: "data-attachment-mime",
      size: "data-attachment-size",
      attachmentId: "data-attachment-id",
    },
  },
  pdf: {
    tag: 'div data-type="pdf"',
    attrs: {
      src: "data-src",
      name: "data-name",
      attachmentId: "data-attachment-id",
      size: "data-size",
    },
  },
  image: {
    tag: "img",
    attrs: {
      src: "src",
      alt: "alt",
      width: "width",
      attachmentId: "data-attachment-id",
      size: "data-size",
      align: "data-align",
    },
  },
  video: {
    tag: "video",
    attrs: { src: "src", attachmentId: "data-attachment-id", size: "data-size" },
  },
};

/**
 * Render a Docmost media node as a single HTML line. Markdown passes such HTML
 * through, so `get_page` output can be sent back to `update_page` without
 * losing file cards, PDF viewers or the link between images and attachments.
 */
export function nodeToHtml(node: AtomNode): string {
  const spec = HTML_ATTRS[node.type];
  if (!spec) return "";
  const parts = Object.entries(spec.attrs)
    .filter(([attr]) => node.attrs?.[attr] != null && node.attrs[attr] !== "")
    .map(([attr, html]) => `${html}="${escapeHtml(String(node.attrs[attr]))}"`);
  const open = `<${[spec.tag, ...parts].join(" ")}>`;
  const tagName = spec.tag.split(" ")[0];
  return tagName === "img" ? open : `${open}</${tagName}>`;
}
