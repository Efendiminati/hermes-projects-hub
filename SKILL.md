---
name: projects-hub
description: Use in Hermes projects. Manage instructions, memory, RAG.
version: 1.0.0
author: EfendEEz
license: MIT
metadata:
  hermes:
    tags: [projects, workspace, memory, rag, desktop-plugin, kanban]
    related_skills: [hermes-agent, obsidian]
---

# Projects Hub (Claude Projects Parity + Hermes Upgrades)

## When to Use

- Creating, organizing, or working inside a named Hermes Project (`projects.db` + Desktop **Projects** tab).
- Updating a project's standing instructions (`.hermes.md` / `AGENTS.md` / `CLAUDE.md`), project-scoped `MEMORY.md`, knowledge snippets, pinned repo files, or reference links.
- Running local RAG search across a project's knowledge base before answering or editing code.

## Workspace Layout (Per Project)

Inside a project's primary folder (`<root>`), Projects Hub stores durable workspace state in standard files:

- **Project Instructions**: `<root>/.hermes.md` (priority 1), `<root>/AGENTS.md` (priority 2), `<root>/CLAUDE.md` (priority 3) — auto-injected by Hermes into every session rooted in `<root>` (20,000-char cap).
- **Project Memory**: `<root>/.hermes-project/MEMORY.md` — project-scoped decisions, requirements, and pitfalls (isolated from other projects; `use_account_memory` toggle in `project.json`).
- **Project Knowledge**: `<root>/.hermes-project/knowledge/` (text/markdown/code snippets) + `pinned_files` in `<root>/.hermes-project/project.json` (live references to repo files, no duplication).
- **Reference Links**: `links` in `<root>/.hermes-project/project.json`.
- **Kanban Link**: tasks with `project=<slug>` or `tenant=<slug>` surface in the project's Kanban tab.

Projects without a local folder store metadata under `$HERMES_HOME/plugin-data/projects-hub/workspaces/<project_id>/`.

## Agent Rules When Working in a Project

1. **Check project memory on entry**: If `<cwd>/.hermes-project/MEMORY.md` exists, read it before making architectural changes.
2. **Save durable project learnings to `MEMORY.md`**, not global memory: requirements, architecture decisions, and repo pitfalls belong in `<root>/.hermes-project/MEMORY.md`.
3. **Search knowledge before asking**: When a project has `.hermes-project/knowledge/` or pinned files, run `scripts/project_ctl.py search <slug> "<query>"` for fast local RAG retrieval.
4. **Keep instructions tight**: `.hermes.md` / `AGENTS.md` is injected on every turn — target 40–60 lines (commands, invariants, gotchas), never dump full docs there; put reference docs in `.hermes-project/knowledge/`.

## Desktop UI & Backend

- **Desktop UI**: `$HERMES_HOME/desktop-plugins/projects-hub/plugin.js` — registers **Projects** sidebar tab (`/projects`), statusbar active-project chip, `⌘K` commands (`Open Projects Hub`, `New Project`), and `Alt+Mod+P` keybind.
- **Backend API**: `$HERMES_HOME/plugins/projects-hub/dashboard/plugin_api.py` mounted at `/api/plugins/projects-hub` (enable via `hermes plugins enable projects-hub`).
- **Hot reload**: In Desktop app, run `⌘K → Reload desktop plugins` after editing `plugin.js`.

## CLI Helper (`scripts/project_ctl.py`)

Run via Python from this skill's directory:

- `python scripts/project_ctl.py list` — list projects with instruction/memory/knowledge/link counts
- `python scripts/project_ctl.py show <slug>` — dump project instructions, memory, knowledge, links
- `python scripts/project_ctl.py set-instructions <slug> --file .hermes.md --text "..."`
- `python scripts/project_ctl.py add-memory <slug> "<bullet>"` — append a dated entry to `MEMORY.md`
- `python scripts/project_ctl.py add-knowledge <slug> <name.md> --text "..."`
- `python scripts/project_ctl.py pin <slug> <rel/path>` — pin an existing repo file
- `python scripts/project_ctl.py add-link <slug> <label> <url>`
- `python scripts/project_ctl.py search <slug> "<query>"` — local RAG search across project context
