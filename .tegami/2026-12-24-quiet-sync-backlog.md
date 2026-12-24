---
packages:
  "@renga/cli": patch
---

### 🐛 A large file no longer stops sync

The short sync after each verb and at session start now sends plan updates first and larger pieces of files last, and leaves pieces over 190 KiB for `renga hub sync`. Before, one large file could hold back every update queued behind it. On a machine still waiting for a file, `renga hub sync` now says so.

### 🎨 The session brief says when sync is behind

When something has waited more than a day to reach the hub, the session brief shows how much is waiting and since when, and Claude Code and Codex show you the same line.
