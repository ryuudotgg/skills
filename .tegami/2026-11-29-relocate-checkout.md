---
packages:
  skills-cli: minor
---

### ✨ Move a checkout with `skills relocate`

`skills relocate <from> <to>` renames a main checkout and keeps it working: its linked worktrees are repaired, it stays pinned to its project under the new folder name, and machine facts and its `<plans>/audit/` folder follow it. A run that fails after the rename is finished by running the same command again.
