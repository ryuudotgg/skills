---
packages:
  "@renga/cli": patch
---

### 🐛 OpenCode eval leads skip the checkout's AGENTS.md

A `renga eval --host opencode` trial now reads its skills' markdown from copies in the run directory, so reading a skill no longer makes OpenCode load the Renga checkout's `AGENTS.md`, in a full run or a paired one.
