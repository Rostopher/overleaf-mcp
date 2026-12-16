---
name: overleaf
description: Use the Overleaf CLI or MCP to read projects, review comments and tracked changes, inspect version history, and compile LaTeX. Use for collaborative manuscript revision when an author or coauthor leaves comments in Overleaf and asks an agent to apply them to a local draft or continue a previous review round.
---

# Overleaf

For a request to list or export comments, fetch the requested threads and return them. When the user wants to revise a manuscript from those comments or resume a review on another device, follow the [manuscript review workflow](references/manuscript-review.md).

## Connect to the intended project

Use the project ID from the user's Overleaf URL or the manuscript's Overleaf Git remote. `overleaf projects` lists accessible projects. Pass `--project PROJECT_ID` when switching projects or machines. Commands otherwise use `OL_PROJECT`, then the default saved on this machine by `overleaf use PROJECT_ID`.

`overleaf status` checks the CLI login cache. Use `overleaf login` when a fresh sign-in is needed and let the user complete any interactive sign-in in the browser. If the user is already signed in to Overleaf in their everyday Chrome, use `overleaf login --main-chrome` instead (add `--profile DIR` for a non-default Chrome profile). The user approves Chrome's connection prompt once, and later commands reuse the saved session. Use `overleaf help` for commands and flags supported by the installed version. With MCP, use `list_projects` and `open_project` and pass `project_id` when switching between projects.

## Read the manuscript and its review panel

| Task | CLI example |
| --- | --- |
| Inspect project metadata and files | `overleaf info`, `overleaf files` |
| Read a source file | `overleaf read main.tex` |
| Get open threads with every reply | `overleaf comments --project PROJECT_ID --full` |
| Export a complete review snapshot, including resolved and orphaned threads | `overleaf comments --project PROJECT_ID --full --resolved --include-orphaned -o review.json` |
| Read one discussion | `overleaf thread THREAD_ID` |
| See pending edits with their full text | `overleaf changes --path main.tex --full-text` |
| Inspect direct edits between two versions | `overleaf history --path main.tex`, then `overleaf diff main.tex --from N --to M` |
| Find a term across files | `overleaf search "citation key"` |
| Check the build or locate tables and figures | `overleaf compile --root main.tex`, `overleaf label-pages --root main.tex --prefix tab:` |

The comments export includes the project, export time, thread IDs, source paths, quoted passages and messages. `--path` filters by path substring. With MCP, `list_comments` accepts `full`, `include_resolved` and `include_orphaned`. `read_comment_thread` returns one thread's messages.

## Apply requested changes

Follow the manuscript project's editing and publication conventions. Local source edits, pushing to Git and publishing to Overleaf are separate actions. For a requested live tracked edit, read the current file and use `find_and_replace` or `edit_file` with tracking enabled. Check the returned tracking status before reporting success or retrying.

For an authorized reply, use `overleaf thread THREAD_ID --reply "…"`. Use `--resolve` or `--reopen` for a requested thread state change. `overleaf accept CHANGE_ID` and `overleaf reject CHANGE_ID` act on tracked edits. A request to revise a passage does not by itself authorize posting a reply, closing the discussion or accepting edits on the shared project.

When reporting a compile, check `verification_complete` and `built_cleanly`. `overleaf compile --log --log-out build.log` saves the detailed log when needed.
