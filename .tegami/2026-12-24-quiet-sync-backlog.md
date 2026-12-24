---
packages:
  "@renga/cli": patch
---

### 🐛 A large file no longer stops sync

Plan updates reach your other machines while a large file waits: the short sync after each verb and at session start sends them first and leaves file pieces over 190 KiB for `renga hub sync`. On a machine still waiting for a file, `renga hub sync` tells you to run it on the machine that has the file.

### 🎨 The session brief says when sync is behind

When something has waited more than a day to reach the hub, the session brief shows how much is waiting and since when, and Claude Code and Codex show you the same line.
