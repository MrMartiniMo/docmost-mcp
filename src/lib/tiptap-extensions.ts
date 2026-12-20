import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import Link from "@tiptap/extension-link";
import { TaskList, TaskItem } from "@tiptap/extension-list";
import { Node, mergeAttributes } from "@tiptap/core";

/**
 * Attributes that are stored as `data-*` attributes in HTML.
 * Node and attribute names must match Docmost's editor schema
 * (packages/editor-ext in docmost/docmost), otherwise Docmost drops them.
 */
const withDataAttrs = (map: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(map).map(([attr, htmlName]) => [
      attr,
      {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute(htmlName),
        renderHTML: (attributes: Record<string, any>) =>
          attributes[attr] == null ? {} : { [htmlName]: attributes[attr] },
      },
    ]),
  );

/** Docmost image: a block node that may point to an uploaded attachment. */
const DocmostImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...withDataAttrs({
        attachmentId: "data-attachment-id",
        size: "data-size",
        align: "data-align",
      }),
    };
  },
});

/** Docmost file card (`attachment` node). */
const DocmostAttachment = Node.create({
  name: "attachment",
  group: "block",
  atom: true,
  addAttributes() {
    return withDataAttrs({
      url: "data-attachment-url",
      name: "data-attachment-name",
      mime: "data-attachment-mime",
      size: "data-attachment-size",
      attachmentId: "data-attachment-id",
    });
  },
  parseHTML() {
    return [{ tag: 'div[data-type="attachment"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ "data-type": "attachment" }, HTMLAttributes)];
  },
});

/** Docmost embedded PDF viewer (`pdf` node). */
const DocmostPdf = Node.create({
  name: "pdf",
  group: "block",
  atom: true,
  addAttributes() {
    return withDataAttrs({
      src: "data-src",
      name: "data-name",
      attachmentId: "data-attachment-id",
      size: "data-size",
    });
  },
  parseHTML() {
    return [{ tag: 'div[data-type="pdf"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ "data-type": "pdf" }, HTMLAttributes)];
  },
});

/** Docmost video (`video` node). */
const DocmostVideo = Node.create({
  name: "video",
  group: "block",
  atom: true,
  addAttributes() {
    return {
      ...withDataAttrs({ attachmentId: "data-attachment-id", size: "data-size" }),
      src: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute("src"),
      },
    };
  },
  parseHTML() {
    return [{ tag: "video[src]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["video", mergeAttributes(HTMLAttributes)];
  },
});

// Extensions used to turn Markdown/HTML into ProseMirror JSON for Docmost.
export const tiptapExtensions = [
  StarterKit.configure({
    // Explicitly enable features that might be disabled in some contexts
    codeBlock: {},
    link: false, // configured separately below
    heading: {},
  }),
  // Docmost images are block nodes
  DocmostImage.configure({
    inline: false,
  }),
  Link.configure({
    openOnClick: false,
  }),
  // Docmost uses taskList/taskItem for checkboxes
  TaskList,
  TaskItem.configure({ nested: true }),
  DocmostAttachment,
  DocmostPdf,
  DocmostVideo,
];
