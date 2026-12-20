# Docmost MCP Server

A Model Context Protocol (MCP) server for [Docmost](https://docmost.com/), enabling AI agents to search, create, modify, and organize documentation pages and spaces – and to add files and images to pages.

> This is a fork of [MrMartiniMo/docmost-mcp](https://github.com/MrMartiniMo/docmost-mcp) by Moritz Krause. It adds:
>
> - **`upload_attachment`** – put screenshots, PDFs and other files on a page
> - **files and images survive `update_page`** – before, every update removed attachments from the page
> - **HTTP mode + Docker image** – run one server next to Docmost instead of on every computer
> - **local bridge** – clients on your computer upload local files to that server quickly
> - task lists, automatic re-login, search fix, unit and integration tests

## Who is this for?

- You run Docmost (self-hosted or cloud) and want an AI assistant such as Claude to read and write your wiki.
- You use an MCP client: Claude Desktop, Claude Code, or any other client that supports MCP.
- Optional: you have a home server or VM with Docker and want the server to run there, next to Docmost.

**Requirements**: Docmost with e-mail/password login (tested with 0.98.1), Node.js 18 or newer – or Docker for the server mode.

## Features

### Core Management

- **`create_page`**: Smart creation tool. Creates content (via import) AND handles hierarchy (nesting under a parent) in one go.
- **`update_page`**: Update a page's content and/or title. Updates are performed via real-time collaboration (WebSocket).
- **`delete_page` / `delete_pages`**: Delete single or multiple pages at once.
- **`move_page`**: Organize pages hierarchically by moving them to a new parent or root.

### Files

- **`upload_attachment`**: Upload a file (image, PDF, office document, …) to a page. By default the file is added to the end of the page – images as image, other files as file card – without touching the rest of the page.
  - Input: `pageId` and either `contentBase64` + `fileName`, or `filePath` (a file on the machine where the server runs). Optional `display`: `auto` (default), `image`, `file` or `none` (upload only).
  - Output: attachment `id`, `fileName`, `fileSize`, `mimeType`, download `url`, and an `html` line that shows the file when placed in `update_page` content.
  - Clear errors for: file not found, file too large (Docmost's `FILE_UPLOAD_SIZE_LIMIT`), page not found, no edit permission.
  - Uses `POST /api/files/upload`, the same endpoint as Docmost's editor.

### Exploration & Retrieval

- **`search`**: Full-text search across spaces with optional space filtering (`query`, `spaceId`).
- **`get_workspace`**: Get information about the current Docmost workspace.
- **`list_spaces`**: View all spaces within the current workspace.
- **`list_groups`**: View all groups within the current workspace.
- **`list_pages`**: List pages within a space (ordered by `updatedAt` descending).
- **`get_page`**: Retrieve full content and metadata of a specific page.

### Technical Details

- **Automatic Markdown Conversion**: Page content is automatically converted from Docmost's internal ProseMirror/TipTap JSON format to clean Markdown for easy agent consumption. Supports all Docmost extensions including callouts, task lists, math blocks, embeds, and more.
- **Files and images survive updates**: `get_page` returns file cards, PDF viewers and uploaded images as single HTML lines (e.g. `<div data-type="attachment" ...>`). When that content is sent back with `update_page`, they stay on the page.
- **Task lists**: `- [ ]` / `- [x]` in Markdown become Docmost checklists.
- **Automatic re-login**: when the Docmost session expires, the server logs in again and retries once.
- **Smart Import API**: Uses Docmost's import API to ensure clean Markdown-to-ProseMirror conversion when creating pages.
- **In-place updates**: `update_page` edits the page through Docmost's real-time collaboration, so the page ID, child pages and page history stay intact.
- **Pagination Support**: Automatically handles pagination for large datasets (spaces, pages, groups).
- **Filtered Responses**: API responses are filtered to include only relevant information, optimizing data transfer for agents.

## Installation

```bash
npm install
npm run build
```

## Configuration

This server requires the following environment variables to be set:

- `DOCMOST_API_URL`: The full URL to your Docmost API (e.g., `https://docs.example.com/api`).
- `DOCMOST_EMAIL`: The email address for authentication.
- `DOCMOST_PASSWORD`: The password for authentication.

Optional:

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_TRANSPORT` | `stdio` | `stdio` (started by the MCP client) or `http` (long-running service, see below) |
| `MCP_AUTH_TOKEN` | – | Required for `http`. Clients send `Authorization: Bearer <token>`. Generate with `openssl rand -hex 32` |
| `MCP_HTTP_HOST` | `127.0.0.1` | Address to listen on (`0.0.0.0` in the Docker image) |
| `MCP_HTTP_PORT` | `3100` | Port to listen on |
| `MCP_HTTP_PATH` | `/mcp` | Path of the MCP endpoint |
| `MCP_HTTP_MAX_BODY_MB` | `70` | Largest request (Base64 makes files about 4/3 bigger) |
| `MCP_UPLOAD_DIR` | – | Only allow `filePath` uploads from this folder. Over HTTP, `filePath` is disabled unless this is set |

## Usage with Claude Desktop / generic MCP Client

Add the following to your MCP configuration (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "docmost-local": {
      "command": "node",
      "args": ["./build/index.js"],
      "env": {
        "DOCMOST_API_URL": "http://localhost:3000/api",
        "DOCMOST_EMAIL": "test@docmost.com",
        "DOCMOST_PASSWORD": "test"
      }
    }
  }
}
```

## Run as a service (Docker / HTTP)

Instead of letting each client start the server, you can run it once as a service – for example in Docker next to Docmost on your home server. It then speaks MCP over HTTP ([Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http)) and needs a token.

```bash
cp .env.example .env        # fill in DOCMOST_* and MCP_AUTH_TOKEN
docker compose up -d --build
curl http://localhost:3100/health   # {"status":"ok"}
```

If Docmost runs on the same Docker host, put both on the same network and use the internal address, e.g. `DOCMOST_API_URL=http://docmost:3000/api`. Download links in tool results still use Docmost's public `APP_URL`.

**Connect a client with the local bridge (recommended)**

A server on another machine cannot read files on your computer, and sending a photo through the chat as Base64 is far too slow. The bridge solves that: your MCP client starts it locally, it forwards all tools to the server and reads files for `upload_attachment` itself. It needs only the server URL and token – your Docmost password stays on the server.

```bash
git clone <this repository> ~/.local/share/docmost-mcp
cd ~/.local/share/docmost-mcp && npm install && npm run build
```

- **Claude Desktop** (`claude_desktop_config.json`):
  ```json
  {
    "mcpServers": {
      "docmost": {
        "command": "node",
        "args": ["/home/YOUR_USER/.local/share/docmost-mcp/build/bridge.js"],
        "env": {
          "MCP_REMOTE_URL": "http://YOUR_SERVER:3100/mcp",
          "MCP_AUTH_TOKEN": "YOUR_TOKEN"
        }
      }
    }
  }
  ```
- **Claude Code**:
  ```bash
  claude mcp add docmost -s user \
    -e MCP_REMOTE_URL=http://YOUR_SERVER:3100/mcp -e MCP_AUTH_TOKEN=YOUR_TOKEN \
    -- node ~/.local/share/docmost-mcp/build/bridge.js
  ```

Then ask, for example: *"Upload ~/Pictures/diagram.png to the Docmost page 'Network'."*

Bridge options: `MCP_UPLOAD_DIR` (only allow files from this folder), `MCP_UPLOAD_TIMEOUT_S` (default 300).

**Without the bridge**

Clients can also connect directly over HTTP – then uploads work only for small files the AI creates itself (`contentBase64`):

- Claude Code: `claude mcp add --transport http docmost http://YOUR_SERVER:3100/mcp --header "Authorization: Bearer YOUR_TOKEN"`
- Claude Desktop through [mcp-remote](https://www.npmjs.com/package/mcp-remote): `"command": "npx", "args": ["-y", "mcp-remote", "http://YOUR_SERVER:3100/mcp", "--allow-http", "--transport", "http-only", "--header", "Authorization:${AUTH_HEADER}"]` with `"env": { "AUTH_HEADER": "Bearer YOUR_TOKEN" }`

**Known limit**: images pasted into a chat cannot be uploaded – the AI only sees them, it never gets the file. Save the image as a file and give the AI its path.

**Security**: the token gives full access to everything the Docmost user can see and edit. Keep the port inside your LAN or VPN. Do not expose it to the internet without HTTPS and a proper authentication layer in front of it.

## Known limitations

- **`update_page` replaces the whole page.** Tables, callouts, toggle blocks (details), math blocks and diagrams (draw.io, Excalidraw) do not survive it yet – they become plain text. Text, headings, lists, task lists, code blocks, quotes, links, images and files do. Avoid `update_page` on pages with tables until this is fixed.
- **Images pasted into a chat cannot be uploaded.** The AI only sees them; it never gets the file. Save the image and give the AI its path.
- **Base64 uploads are for small files.** The AI has to write out every character, so use `filePath` (locally or through the bridge) for real files.
- **Spaces cannot be created** through this server; create them in the Docmost UI.
- Docmost replaces blanks in file names with `_`; `upload_attachment` returns the stored name.

## Development

```bash
# Watch mode
npm run watch

# Build
npm run build

# Unit tests
npm test

# Integration tests against a throwaway Docmost in Docker
docker compose -f test/docker-compose.yml up -d
npm run test:integration
docker compose -f test/docker-compose.yml down -v
```

The integration tests start the MCP server over stdio and HTTP and check uploads, page content round trips and error messages against a real Docmost. Never point them at a real wiki.

## License

[MIT](LICENSE) – original work by Moritz Krause, changes in this fork by Martin Schramm.
