import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerListProjects } from "./tools/listProjects.js";
import { registerOpenProject } from "./tools/openProject.js";
import { registerListFiles } from "./tools/listFiles.js";
import { registerReadFile } from "./tools/readFile.js";
import { registerEditFile } from "./tools/editFile.js";
import { registerFindAndReplace } from "./tools/findAndReplace.js";
import { registerCompile, registerLabelPages, registerReadLog } from "./tools/compile.js";
import { registerComments } from "./tools/comments.js";
import { registerTrackedChanges } from "./tools/trackedChanges.js";
import { registerTrackChangesState } from "./tools/trackChangesState.js";
import { registerSearchProject } from "./tools/searchProject.js";
import { registerProjectFiles } from "./tools/projectFiles.js";
import { registerHistory } from "./tools/history.js";

const SERVER_NAME = "overleaf-cli";
// Read once from the published package.json so a release bump can never
// desync from what the MCP handshake reports. Works in both `tsx` (src/)
// and the built layout (dist/) because the file is one level above each.
import { createRequire } from "node:module";
const SERVER_VERSION = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

const INSTRUCTIONS = [
  "Overleaf MCP server. Operates on .tex files via Overleaf's Socket.IO web API",
  "(not the Git bridge), so edits land in real time and respect tracked-changes mode.",
  "",
  "Every project tool accepts an optional project_id. When MCP sessions may change",
  "between calls (e.g. behind an HTTP gateway), pass it on every call; the tool opens",
  "the project when needed. A read with a different project_id switches the active",
  "project but never retargets writes: a write without project_id is refused unless",
  "it goes to the project last confirmed by open_project or by a write naming it.",
  "",
  "Typical flow:",
  "  1. list_projects -> pick an id",
  "  2. open_project(id) -> joins the Socket.IO room, returns file tree + tc state",
  "  3. read_file / edit_file by path (e.g. 'chapters/intro.tex')",
  "  4. compile to verify edits build",
  "",
  "Review workflow: open_project reports track_changes_on_for_me; set_track_changes",
  "turns tracking on or off for the current user. search_project finds text across all docs.",
  "",
  "Files: create_project, create_doc, create_folder, upload_file, rename_entity,",
  "move_entity, delete_entity. History: list_history, then diff_file between two",
  "versions. After compile, label_pages gives the PDF page of every \\label.",
  "",
  "Auth UX (important for the user-facing message):",
  "If no session cookie is stored yet, or the previous one has expired (Overleaf",
  "cookies last ~5 days), the next tool call will spawn an isolated Chrome window",
  "pointed at Overleaf so the user can log in. The window uses a dedicated profile",
  "that does NOT share the user's main browser data, saved passwords, or any",
  "password-manager extension — they must type their Overleaf credentials (or",
  "click their SSO provider) manually. The window then closes automatically.",
  "Before triggering an Overleaf tool call when you don't already know the user",
  "is authenticated, briefly warn them: \"a Chrome window may pop up asking you",
  "to log in — type your credentials there, it's a clean isolated profile.\"",
].join("\n");

export function createServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "ping",
    {
      title: "Ping",
      description: "Health check. Returns 'pong' and the server version. Does not contact Overleaf.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => ({
      content: [{ type: "text", text: `pong (${SERVER_NAME} v${SERVER_VERSION})` }],
    }),
  );

  registerListProjects(server);
  registerOpenProject(server);
  registerListFiles(server);
  registerReadFile(server);
  registerEditFile(server);
  registerFindAndReplace(server);
  registerCompile(server);
  registerReadLog(server);
  registerLabelPages(server);
  registerComments(server);
  registerTrackedChanges(server);
  registerTrackChangesState(server);
  registerSearchProject(server);
  registerProjectFiles(server);
  registerHistory(server);
  return server;
}
