# hermes-projects-hub — agent notes

## Multi-agent coordination

Every agent follows the shared protocol: `C:/Users/EfendEEz/Documents/Obsidian Vault/Agents/shared/protocol.md` (lock, branches, handoff, notes); read it before editing. Core: `.agent-lock` present → stop and report; absent → take it, work on `<agent>/<slug>`, never commit to `main` or `push --force`.
