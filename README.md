# Hermes Projects Hub

Claude Desktop **Projects** feature-parity + Hermes-native upgrades — packaged as a combined **Hermes Desktop UI plugin**, **dashboard backend API**, and **Hermes Skill**.

## Features

- **Sidebar `Projects` tab (`/projects`)**, statusbar active-project chip, `⌘K` commands (`Open Projects Hub`, `New Project`), and `Alt+Mod+P` keybind.
- **Projects Grid**: search, `Active / Starred / All / Archived` filters, sort, star/pin, accent colors, **Scan & Import Local Repos** auto-discovery, live **Git branch & dirty count**, instruction/memory/knowledge/Kanban badges.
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
hermes skills install https://raw.githubusercontent.com/Efendiminati/hermes-projects-hub/main/SKILL.md
```
(Hermes' skills hub only searches its fixed GitHub tap list — OpenAI, Anthropic, HuggingFace, NVIDIA, … — so a third-party repo installs by direct `SKILL.md` URL or from a registry, not by `owner/repo`.)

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

## Disclosure

- **Filesystem**: Reads and writes `.hermes.md` / `AGENTS.md` / `CLAUDE.md` and `.hermes-project/` (`MEMORY.md`, `project.json`, `knowledge/`) inside registered project folders, plus `~/.hermes/plugin-data/projects-hub/meta.json`. The optional **Scan repos** action lists top-level subdirectories under `~/projects`, `~/source/repos`, `~/code`, `~/dev`, `~/workspace`, and `~` to detect unregistered repositories.
- **Local databases**: Reads Hermes's local `projects.db` (and writes via `hermes_cli.projects_db` when importing discovered repos) and reads/creates tasks in local `kanban.db` via `hermes_cli.kanban_db`.
- **Subprocesses**: Runs read-only `git -C <repo> rev-parse --abbrev-ref HEAD` and `git -C <repo> status --porcelain` (2s timeout) to show branch and dirty-file badges.
- **Network & credentials**: Makes zero outbound network calls, collects zero telemetry, and requires no API keys or environment variables.

## License

MIT
