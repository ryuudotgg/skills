---
packages:
  "@renga/cli": minor
---

### ✨ `renga relocate` moves the Renga checkout

Run at a terminal, `renga relocate` now moves the checkout Renga runs from: it points the links in `~/.agents/skills` at the new place and reruns the installer there, so the CLI, the hooks and the Claude and Codex permission rules follow the folder. OpenCode's rules for the old path stay in its config, and `renga relocate` now prints a `left` line for an OpenCode config that names the old path.
