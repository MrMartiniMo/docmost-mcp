import axios from "axios";
import { createReadStream, promises as fsp, type ReadStream } from "fs";
import { homedir } from "os";
import { basename, resolve, sep } from "path";

/** Where the file comes from: a path on the server's machine or Base64 data. */
export interface UploadSource {
  filePath?: string;
  contentBase64?: string;
  fileName?: string;
}

export interface UploadFile {
  /** Returns the file content; called again if the request is retried. */
  data: Buffer | (() => ReadStream);
  fileName: string;
  size: number;
}

export class UploadError extends Error {}

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/** Keep only the last path segment, so a name cannot point elsewhere. */
const cleanFileName = (name: string) => basename(name.replace(/\\/g, "/")).trim();

async function isInside(dir: string, file: string): Promise<boolean> {
  const realDir = await fsp.realpath(dir);
  const realFile = await fsp.realpath(file);
  return realFile.startsWith(realDir.endsWith(sep) ? realDir : realDir + sep);
}

export async function readUploadSource(
  source: UploadSource,
  options: { uploadDir?: string; allowFilePath: boolean },
): Promise<UploadFile> {
  const { filePath, contentBase64 } = source;

  if (filePath && contentBase64) {
    throw new UploadError("Pass either filePath or contentBase64, not both.");
  }

  if (contentBase64 !== undefined) {
    const fileName = source.fileName && cleanFileName(source.fileName);
    if (!fileName) {
      throw new UploadError("fileName is required when sending contentBase64.");
    }
    // Accept plain Base64 and data URLs ("data:image/png;base64,....")
    const raw = contentBase64.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(raw)) {
      throw new UploadError("contentBase64 is not valid Base64.");
    }
    const data = Buffer.from(raw, "base64");
    if (data.length === 0) {
      throw new UploadError("contentBase64 is empty.");
    }
    return { data, fileName, size: data.length };
  }

  if (!filePath) {
    throw new UploadError("Pass filePath (a file on the server's machine) or contentBase64.");
  }

  if (!options.allowFilePath) {
    throw new UploadError(
      "filePath is not available: this server runs over HTTP on another machine and cannot see your files. " +
        "Connect through the local bridge (docmost-mcp-bridge), which reads local files for you. " +
        "Small generated files can be sent as contentBase64 with fileName.",
    );
  }

  const absPath = resolve(filePath.replace(/^~(?=$|[\\/])/, homedir()));

  let stat;
  try {
    stat = await fsp.stat(absPath);
  } catch (error: any) {
    if (error.code === "ENOENT") throw new UploadError(`File not found: ${absPath}`);
    if (error.code === "EACCES") throw new UploadError(`No permission to read file: ${absPath}`);
    throw new UploadError(`Cannot read file ${absPath}: ${error.message}`);
  }
  if (!stat.isFile()) {
    throw new UploadError(`Not a file: ${absPath}`);
  }

  if (options.uploadDir && !(await isInside(options.uploadDir, absPath))) {
    throw new UploadError(
      `File is outside the allowed upload directory (MCP_UPLOAD_DIR=${options.uploadDir}): ${absPath}`,
    );
  }

  return {
    data: () => createReadStream(absPath),
    fileName: (source.fileName && cleanFileName(source.fileName)) || basename(absPath),
    size: stat.size,
  };
}

/** Turn a failed upload request into a message the AI (and the user) can act on. */
export function describeUploadError(error: unknown, pageId: string, size: number): Error {
  if (error instanceof UploadError) return error;
  if (!axios.isAxiosError(error)) return error as Error;

  const status = error.response?.status;
  const body: any = error.response?.data;
  const serverMessage =
    (body && typeof body === "object" && (body.message || body.error)) || error.message;

  switch (status) {
    case 413:
      return new UploadError(
        `File too large (${formatBytes(size)}). Docmost rejected it: ${serverMessage}. ` +
          "The limit is FILE_UPLOAD_SIZE_LIMIT on the Docmost server (default 50mb), " +
          "or the body size limit of a reverse proxy in front of Docmost.",
      );
    case 404:
      return new UploadError(
        `Page not found: ${pageId}. Use a page ID from list_pages or search.`,
      );
    case 403:
      return new UploadError(
        `No permission to add files to page ${pageId}. The Docmost user needs edit rights in this space.`,
      );
    case 401:
      return new UploadError("Docmost login failed. Check DOCMOST_EMAIL and DOCMOST_PASSWORD.");
    case undefined:
      return new UploadError(`Cannot reach Docmost: ${error.code || error.message}`);
    default:
      return new UploadError(`Docmost rejected the upload (HTTP ${status}): ${serverMessage}`);
  }
}
