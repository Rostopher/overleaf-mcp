# overleaf-mcp

An MCP server for [Overleaf](https://www.overleaf.com) that lets a Claude or other agent navigate projects, read/edit `.tex` files, compile, and work with review-panel comments — over Overleaf's **real web/Socket.IO API**, the same channel the official web editor uses.

The one feature no existing Overleaf MCP can deliver: when a project has **track-changes** enabled, the agent's edits appear as **pending suggestions in the Review panel**, the same way a human collaborator's edits do. You and your collaborators can accept or reject each suggestion. You can also ask the agend to accept/reject them (e.g. *"accept all suggestions about typos"*).

## Why a new MCP

The three existing Overleaf MCPs ([mjyoo2/overleafmcp](https://github.com/mjyoo2/overleafmcp), [YounesBensafia/overleaf-mcp-server](https://github.com/YounesBensafia/overleaf-mcp-server), [GhoshSrinjoy/Overleaf-mcp](https://github.com/GhoshSrinjoy/Overleaf-mcp)) all write through Overleaf's **Git bridge**, which has two problems for collaborative academic work:

1. Commits show up in Overleaf with delay (the bridge polls).
2. Git-bridge writes **bypass tracked changes entirely** — even when track-changes mode is on, edits land as direct overwrites, not as suggestions for review.

The [`overleaf-workshop`](https://github.com/overleaf-workshop/overleaf-workshop) VSCode extension already uses Overleaf's Socket.IO API rather than Git, but doesn't yet emit tracked changes ([issue #94](https://github.com/overleaf-workshop/overleaf-workshop/issues/94)).

`overleaf-mcp` solves both: a minimal Socket.IO 0.9 client over `fetch` + `ws@8`, plus the `meta.tc` ID seed on `applyOtUpdate` that flips Overleaf's server-side `RangesTracker` into track-changes mode. Overleaf strictly validates outbound update metadata: clients send only `meta.tc`; fields such as `source` and `user_id` are added by the server to inbound updates.

## Status

This fork integrates the upstream v0.4.0 project, history, file, search, tracking and page tools. Run `overleaf help` for the CLI commands.

## Agent skill

The [Overleaf skill](skills/overleaf/SKILL.md) covers everyday CLI and MCP operations and collaborative manuscript review. For example, ask your agent to “pull the comments I added in Overleaf, apply them to the local draft, and tell me which passages changed.” The skill directory is included in the npm package as well as the source checkout.

After the CLI setup below, install the whole `skills/overleaf` directory on each device so its review reference is available. For agents that discover `~/.agents/skills`, run this from the repository root on macOS or Linux:

```sh
mkdir -p ~/.agents/skills/overleaf
cp -R skills/overleaf/. ~/.agents/skills/overleaf/
```

In PowerShell:

```powershell
$skillDir = Join-Path $env:USERPROFILE '.agents/skills/overleaf'
New-Item -ItemType Directory -Force -Path $skillDir | Out-Null
Copy-Item -Path 'skills/overleaf/*' -Destination $skillDir -Recurse -Force
```

## Tools

| Tool | Description |
|---|---|
| `ping` | Health check. Does not contact Overleaf. |
| `list_projects` | Lists projects on the configured account, sorted by most recently updated. Supports `name_contains`, `include_archived`, `include_trashed`, `limit`. |
| `open_project` | Joins a project's real-time session and caches its file tree. Returns rich metadata: `root_doc_path`, `compiler`, `spell_check_language`, `public_access_level`, owner + members (with privileges), and whether track-changes is on for your user. |
| `list_files` | Lists the file tree of the open project (cached, no network). Filter by `kind` and `path_contains`. |
| `read_file` | Reads a doc (returns text + OT version + a summary of tracked changes / comments) or a binary file (base64 + MIME). `path` is optional — defaults to the project's root doc. |
| `edit_file` | Replaces a doc's contents. Computes a minimal diff via `diff-match-patch`, submits it as an OT operation, and adds `meta.tc` to request a pending Review-panel suggestion by default. It then re-reads the doc ranges and reports `tracked: true` only when the suggestion is confirmed; an expected-but-unconfirmed suggestion is a tool error. Pass `track: "off"` to request a direct edit or `track: "auto"` to honor the project's setting. `path` is optional — defaults to the root doc. |
| `find_and_replace` | Surgical edit: replace one occurrence (or all, with `replace_all: true`) without re-emitting the rest of the doc. Ambiguous matches return line:col locations. It shares `edit_file`'s OT, tracking defaults, and post-edit range verification. |
| `list_tracked_changes` | Enumerates every pending tracked-change suggestion across the open project, with author name + email, doc path, op kind (insert/delete), position, op text, change_id. Filter by `author_email`, `author_id_endswith`, `path_contains`, `kind`, `text_contains`, `limit`. |
| `accept_changes` | Accepts one or more tracked changes by ID, filters (author/path/kind/text), or `all: true` (from `list_tracked_changes`). Multi-doc groups are batched automatically. Irreversible. |
| `reject_changes` | Rejects one or more tracked changes by ID, filters (author/path/kind/text), or `all: true`. Implemented as `applyOtUpdate` with the inverse op + `u:true` (same pathway Overleaf's web client uses). Irreversible. |
| `compile` | Triggers an Overleaf compile and returns a unified summary: `status`, `built_cleanly` (true iff PDF + successfully fetched log + zero LaTeX errors), `verification_complete`, `page_count`, `log_available`, `error_count`, `warning_count`, `first_errors` (sample), output files, and timings. Log-fetch failures fail closed instead of reporting a clean build. Pass `root_doc`, `draft`, `stop_on_first_error` to control. |
| `read_log` | Returns the full `output.log` from the most recent compile, with `!`-prefixed error lines surfaced at the top. Use when `compile`'s inline summary isn't enough context. |
| `list_comments` | Lists review-panel comment threads with doc path, quoted text, author, latest-message preview. Supports `include_orphaned`, `include_resolved`, `path_contains`, `full`. |
| `read_comment_thread` | Returns the full message history of one thread. |
| `reply_comment` | Posts a new message to an existing thread. |
| `resolve_comment` | Marks a thread resolved. |
| `reopen_comment` | Reopens a resolved thread. |
| `list_history`, `diff_file` | View recent changes and compare two versions of a file. |
| `search_project` | Search across project documents with plain text or regex. |
| `set_track_changes` | Toggle tracking for the current user. |
| `label_pages` | Read label numbers and pages from the last compile. The CLI `label-pages` compiles first. |
| `create_project`, `create_doc`, `create_folder` | Create projects and add documents or folders. |
| `upload_file`, `rename_entity`, `move_entity`, `delete_entity` | Manage project files. Local upload paths must be under MCP roots or `OL_UPLOAD_DIRS`. |

## Typical workflow

Things to ask Claude once `overleaf-mcp` is connected:

- _"Accept every pending tracked change by John Doe that's only adjusting punctuation or whitespace."_ — uses `list_tracked_changes(author_email: "...")` → LLM filters by op text → `accept_changes(...)`.
- _"List my recent Overleaf projects."_
- _"Open my thesis project and show me what comments my collaborators have left."_
- _"Read intro.tex and fix the missing comma in the second paragraph."_  → with track-changes on, this lands as a tracked suggestion.
- _"Compile the project and tell me what the LaTeX errors mean."_  → uses `compile` then `read_log` automatically.
- _"For each open comment thread, suggest a fix and reply with what you did."_  → end-to-end review workflow.

## Requirements

- Node ≥ 20
- An Overleaf account (overleaf.com or self-hosted Community Edition)

## Quick start

Install the CLI from this fork on each device.

```sh
git clone https://github.com/Rostopher/overleaf-mcp.git
cd overleaf-mcp
npm ci
npm run build
npm link
```

To use an existing Overleaf sign-in, open `chrome://inspect/#remote-debugging` in your everyday Chrome and enable **Allow remote debugging**. Run the project query twice in separate CLI processes.

```sh
overleaf projects --limit 1
overleaf projects --limit 1
```

On a fresh installation, approve the first connection in Chrome and sign in to Overleaf if prompted. The second query uses the session saved on this device. To inspect the cache, run `overleaf status`. To remove it, run `overleaf logout --confirm`.

For an MCP client, replace the example path with the absolute path to the built file. For self-hosted Community Edition, set `OL_BASE_URL` in the server's `env`.

```json
{
  "mcpServers": {
    "overleaf": {
      "command": "node",
      "args": ["/absolute/path/to/overleaf-mcp/dist/index.js"]
    }
  }
}
```

## Authentication

The session cookie lives in a plaintext file at `<configDir>/overleaf-mcp/cookie.json` (mode 0600), where `<configDir>` is `~/Library/Application Support` on macOS, `$XDG_CONFIG_HOME` (or `~/.config`) on Linux, `%APPDATA%` on Windows. The CSRF token is auto-discovered from the `/project` page on each session — no separate copy needed.

### Signing in with this fork

The locally installed `overleaf` CLI and MCP share a login cache. Normal commands try the saved session first. `overleaf status` checks it and `overleaf login` explicitly refreshes it.

To reuse the Overleaf sign-in of your everyday Google Chrome, run `overleaf login --main-chrome`. If Chrome is not accepting connections, the CLI starts or raises Chrome and waits while you paste `chrome://inspect/#remote-debugging` into its address bar and turn on **Allow remote debugging**. Chrome does not let other programs open `chrome://` pages. Approve Chrome's connection prompt. The CLI then loads the Overleaf dashboard in a temporary tab of that profile; sign in there if Overleaf asks. It reads only the www.overleaf.com session cookie, closes the tab, verifies the session with Overleaf, and saves it to the login cache. Later commands, such as reading and replying to comments, resolving threads and editing text, use the cache even with Chrome closed. Unlike plain `overleaf login`, this command never falls back to the dedicated profile. If you use multiple Chrome profiles, pass the directory name or the complete **Profile Path** shown in `chrome://version` in the profile you use for Overleaf:

```sh
overleaf login --main-chrome --profile "Profile 1"
```

For `https://www.overleaf.com`, enable **Allow remote debugging** in `chrome://inspect/#remote-debugging` in your everyday Chrome. When the cache is missing or expires, approve the connection prompt. The CLI opens a temporary Overleaf tab in that browser. If Overleaf asks you to sign in, do so in the tab. The CLI closes its tab and verifies the session with Overleaf before replacing the cache. Subsequent commands use the cache even with Chrome closed. A denied or timed-out connection ends the attempt.

If Chrome is unavailable or remote debugging is disabled, this fork opens its dedicated profile. Self-hosted instances, `OL_BROWSER`, and `OL_INSECURE=1` also use the dedicated profile.

> ⚠️ The session cookie grants full account access. The cookie file is mode 0600 but plaintext on disk. Treat it like a password. Remove it with `overleaf-mcp logout --confirm`.

### Environment variables

| Var | Default | Notes |
|---|---|---|
| `OL_BASE_URL` | `https://www.overleaf.com` | Override for self-hosted Overleaf. |
| `OL_BROWSER` | auto-detected | Path to a Chromium-family browser if auto-detection fails (Chrome / Brave / Edge / Arc / Chromium). |
| `OL_INSECURE` | — | Set to `1` to pass `--ignore-certificate-errors` to the captured Chrome instance — for self-hosted CE with a self-signed cert. |
| `OL_CSRF` | auto-discovered | Force a specific CSRF token. Only needed if your server doesn't ship the `ol-csrfToken` meta tag. |
| `OL_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. Goes to stderr; stdout is reserved for MCP JSON-RPC. |

## Troubleshooting

**`Session cookie rejected (redirected to /login)`** means Overleaf has requested a fresh login. A project command refreshes it automatically. You can also run `overleaf login`.

**`No Chromium-family browser found`** — install Chrome (or Brave/Edge/Arc/Chromium), or set `OL_BROWSER` to a binary path.

**`Socket.IO handshake returned 502`** — Overleaf's load balancer rejected the WebSocket upgrade. Usually means the cookie was rejected — `overleaf-mcp` should auto-recover on the next tool call.

**`Could not find ol-csrfToken meta tag`** — your Overleaf server doesn't expose the CSRF meta tag (rare; mostly very old Community Edition). Set `OL_CSRF` explicitly.

**Edits land but don't show up as tracked suggestions** — confirm track-changes is on for *your user* on this project (Menu → Settings → Track Changes → "For me" or "For everyone"). `open_project` reports the detected state under `track_changes_on_for_me`. To force tracking regardless, pass `track: "on"` to `edit_file`.

**An edit returned `tracking_status: "not_found"` or `"indeterminate"`** — the text operation may already have landed, but the server did not provide a matching Review-panel range that the MCP could confirm. Stop automated editing and inspect the document in Overleaf before retrying. `tracked: true` is reserved for confirmed ranges.

**Compile succeeds but `read_log` returns 404** — Overleaf needs `?clsiserverid=...` to route to the right CLSI worker; we add this automatically from the previous compile response. If you see this, the previous compile may not have completed; re-run `compile` and then `read_log`.

## Acknowledgements

- [`overleaf-workshop`](https://github.com/overleaf-workshop/overleaf-workshop) by @iamhyc and contributors — protocol reference for the HTTP + Socket.IO flow, comment thread endpoints. The `94-review-panel` branch was the source for the comment data shapes.
- [`overleaf/overleaf`](https://github.com/overleaf/overleaf) — `libraries/ranges-tracker/index.cjs` and `services/document-updater/RangesManager.js` are the authoritative source for how tracked changes are emitted (the `update.meta.tc` flag and ID seed format).
- [`googlecolab/colab-mcp`](https://github.com/googlecolab/colab-mcp) — UX reference for what an agent-friendly MCP into a hosted editor should feel like.

## License

**AGPL-3.0-or-later** — see [`LICENSE`](./LICENSE).

overleaf-mcp incorporates code ported from two AGPL-3.0 projects (overleaf-workshop and overleaf/overleaf — see Acknowledgements), so the combined work is distributed under the same terms. Practical implications:

- You can use, study, and modify overleaf-mcp freely.
- If you redistribute it, modified or not, recipients must also receive the source under AGPL-3.0.
- If you run a **modified** version as a network service that users interact with, you must make the modified source available to those users. Running unmodified overleaf-mcp as your own personal MCP server is unaffected.
