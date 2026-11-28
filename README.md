# Hermes Projects Hub

Claude Desktop **Projects** feature-parity + Hermes-native upgrades — packaged as a combined **Hermes Desktop UI plugin**, **dashboard backend API**, and **Hermes Skill**.

## Features

- **Sidebar `Projects` tab (`/projects`)**, statusbar active-project chip, `⌘K` commands (`Open Projects Hub`, `New Project`), and `Alt+Mod+P` keybind.
- **Projects Grid**: search, `Active / Starred / All / Archived` filters, sort, star/pin, accent colors, live **Git branch & dirty count**, instruction/memory/knowledge/Kanban badges.
- **2-Column Project Workspace** (Claude Projects layout):
  - **Left**: inline *Start a new chat in project* composer (creates session rooted in project `cwd` + submits prompt + opens chat), searchable project **Chats** list, **Local RAG Knowledge Search**, and linked **Kanban** tasks with quick-create.
  - **Right**:
    - **Instructions**: writes real `.hermes.md` / `AGENTS.md` / `CLAUDE.md` (auto-injected by Hermes, Claude Code, and Codex; 20k-char counter).
    - **Memory**: project-scoped `.hermes-project/MEMORY.md` + global account memory toggle.
    - **Knowledge Base**: snippets in `.hermes-project/knowledge/`, **pin live repo files** (zero duplication), context budget meter, and RAG indicator.
    - **Folders & Reference Links**: multi-folder management, set primary, reveal in file manager, external links.
- **CLI Helper**: `scripts/project_ctl.py` for agents and terminal workflows.

## Install

### As a Hermes Plugin (Desktop UI + Backend API)
```bash
hermes plugins install https://github.com/Efendiminati/hermes-projects-hub
hermes plugins enable projects-hub
```
Then in Hermes Desktop: `Ctrl+K` / `⌘K` → **Reload desktop plugins**.

### As a Hermes Skill
```bash
hermes skills install Efendiminati/hermes-projects-hub
```

## Layout

```
├── plugin.yaml                # Hermes plugin manifest
├── desktop/plugin.js          # Hermes Desktop UI plugin (@hermes/plugin-sdk)
├── dashboard/
│   ├── manifest.json          # Dashboard API manifest
│   └── plugin_api.py          # FastAPI router (/api/plugins/projects-hub)
├── SKILL.md                   # Hermes skill instructions
└── scripts/project_ctl.py     # CLI helper for project context & RAG
```

## License

MIT
