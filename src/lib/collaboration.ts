import { HocuspocusProvider } from "@hocuspocus/provider";
import { TiptapTransformer } from "@hocuspocus/transformer";
import * as Y from "yjs";
import WebSocket from "ws";
import { tiptapExtensions } from "./tiptap-extensions.js";
import { markdownToProseMirror } from "./markdown-to-prosemirror.js";

// @ts-ignore
global.WebSocket = WebSocket;

// Re-exported for backwards compatibility
export { convertTaskLists } from "./markdown-to-prosemirror.js";

/** Build the collaboration WebSocket URL (wss://host/collab) from the API URL. */
export function collabUrlFromApiUrl(baseUrl: string): string {
  let wsUrl = baseUrl.replace(/^http/, "ws");
  try {
    const urlObj = new URL(wsUrl);
    // Remove /api suffix if present, as the websocket is mounted on root /collab
    urlObj.pathname = urlObj.pathname.replace(/\/api\/?$/, "");
    urlObj.pathname = urlObj.pathname.replace(/\/$/, "") + "/collab";
    return urlObj.toString();
  } catch (e) {
    // Fallback if URL parsing fails
    return wsUrl.endsWith("/collab")
      ? wsUrl
      : wsUrl.replace(/\/$/, "") + "/collab";
  }
}

/**
 * Open the page's collaborative document, apply `mutate` once it is synced and
 * keep the connection open briefly so Docmost can persist the change.
 */
function editPageRealtime(
  pageId: string,
  collabToken: string,
  baseUrl: string,
  mutate: (ydoc: Y.Doc) => void,
): Promise<void> {
  const wsUrl = collabUrlFromApiUrl(baseUrl);
  console.error(`Connecting to WebSocket: ${wsUrl} (page ${pageId})`);

  const ydoc = new Y.Doc();

  return new Promise<void>((resolve, reject) => {
    // Safety timeout
    const timer = setTimeout(() => {
      if (provider) provider.destroy();
      reject(new Error("Connection timeout to collaboration server"));
    }, 25000);

    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: `page.${pageId}`,
      document: ydoc,
      token: collabToken,
      // @ts-ignore - Required for Node.js environment
      WebSocketPolyfill: WebSocket as any,
      onSynced: () => {
        try {
          mutate(ydoc);
          clearTimeout(timer);

          // Resolve immediately so the user doesn't have to wait
          resolve();

          // Keep connection open in background for save/sync (Docmost has 10s debounce)
          setTimeout(() => {
            try {
              provider.destroy();
            } catch (err) {}
          }, 15000);
        } catch (e) {
          clearTimeout(timer);
          provider.destroy();
          reject(e);
        }
      },
      onAuthenticationFailed: () => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error("Authentication failed for collaboration connection"));
      },
    });
  });
}

/** Replace the whole page content with the given Markdown. */
export async function updatePageContentRealtime(
  pageId: string,
  markdownContent: string,
  collabToken: string,
  baseUrl: string,
): Promise<void> {
  const tiptapJson = await markdownToProseMirror(markdownContent);

  return editPageRealtime(pageId, collabToken, baseUrl, (ydoc) => {
    // Prepare the new content in a separate doc
    const tempDoc = TiptapTransformer.toYdoc(
      tiptapJson,
      "default",
      tiptapExtensions,
    );

    ydoc.transact(() => {
      const fragment = ydoc.getXmlFragment("default");
      // 1. Clear existing content
      if (fragment.length > 0) {
        fragment.delete(0, fragment.length);
      }
      // 2. Apply new content from tempDoc (fresh IDs, so it effectively replaces)
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(tempDoc));
    });
  });
}

/** A ProseMirror node without children (e.g. image or attachment). */
export interface AtomNode {
  type: string;
  attrs: Record<string, string | number | null | undefined>;
}

/**
 * Append block nodes to the end of a page without touching the existing content.
 */
export async function appendNodesToPage(
  pageId: string,
  nodes: AtomNode[],
  collabToken: string,
  baseUrl: string,
): Promise<void> {
  return editPageRealtime(pageId, collabToken, baseUrl, (ydoc) => {
    const fragment = ydoc.getXmlFragment("default");
    const elements = nodes.map((node) => {
      const el = new Y.XmlElement(node.type);
      for (const [key, value] of Object.entries(node.attrs)) {
        if (value !== null && value !== undefined) el.setAttribute(key, value as any);
      }
      return el;
    });
    ydoc.transact(() => fragment.insert(fragment.length, elements));
  });
}
