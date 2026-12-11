---
packages:
  "@renga/cli": patch
---

### 🐛 OpenCode eval leads read skill markdown clear of the checkout's AGENTS.md

A `renga eval --host opencode` trial now reads its skills' markdown from copies in the run directory, so reading a skill's markdown no longer makes OpenCode load the Renga checkout's `AGENTS.md`, in a full run or a paired one. Other skill files, such as scripts, still resolve into the checkout.
