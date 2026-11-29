---
packages:
  skills-cli: patch
---

### 🎨 `skills relocate` keeps Claude Code's trust and MCP servers

`skills relocate` moves the checkout's entries in `~/.claude.json` to the new path, so Claude Code keeps its trust, its MCP servers and its repository paths there, and every other byte of the file stays. A file it cannot edit safely is refused before the move, and one that breaks after the move fails the run until the same command is run again.
